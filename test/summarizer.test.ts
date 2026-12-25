import { describe, it, expect, vi } from "vitest";
import type { AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getDefaultConfig, type LcmConfig } from "../src/config.js";
import {
  buildStreamOptions,
  callCompactionModel,
  resolveCandidateModels,
} from "../src/compaction/summarizer.js";

function makeUsage(output: number, reasoning?: number) {
  return {
    input: 100,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens: 100 + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeMockCtx(
  sessionModel: Model<any> | undefined,
  streamHandler: (model: Model<any>, opts?: SimpleStreamOptions) => Promise<AssistantMessage>,
  registryModels: Model<any>[] = [],
) {
  const calls: Array<{ model: Model<any>; options?: SimpleStreamOptions }> = [];
  const allModels = sessionModel ? [sessionModel, ...registryModels] : registryModels;

  const ctx: any = {
    model: sessionModel,
    modelRegistry: {
      find: (provider: string, id: string) =>
        allModels.find((m) => m.provider === provider && m.id === id),
      getAll: () => allModels,
      getAvailable: () => allModels,
      streamSimple: (model: Model<any>, _context: any, options?: SimpleStreamOptions) => {
        calls.push({ model, options });
        return {
          result: () => streamHandler(model, options),
        };
      },
    },
  };

  return { ctx, calls };
}

describe("Summarizer (privacy, thinking control, maxTokens & protective retry)", () => {
  it("defaults to compactionModels: [] and calls ONLY ctx.model (zero external models)", async () => {
    const config = getDefaultConfig();
    expect(config.compactionModels).toEqual([]);
    expect(config.summarizerMaxTokens).toBe(8192);
    expect(config.leafChunkTokens).toBe(24000);
    expect(config.leafPassConcurrency).toBe(1);

    const localModel: Model<any> = {
      provider: "local-llama",
      id: "qwen3-32b",
      reasoning: true,
      contextWindow: 262144,
      maxTokens: 16384,
    };
    const cloudModel: Model<any> = {
      provider: "anthropic",
      id: "claude-haiku-4-5",
      reasoning: false,
      contextWindow: 200000,
      maxTokens: 8192,
    };

    const { ctx, calls } = makeMockCtx(
      localModel,
      async () => ({
        role: "assistant",
        content: [{ type: "text", text: "Concise local summary." }],
        stopReason: "stop",
        usage: makeUsage(40),
        timestamp: Date.now(),
      }),
      [cloudModel],
    );

    const candidates = resolveCandidateModels(ctx, config);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.provider).toBe("local-llama");

    const res = await callCompactionModel(ctx, config, "Summarize this");
    expect(res.text).toBe("Concise local summary.");
    expect(res.modelId).toBe("local-llama/qwen3-32b");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options?.maxTokens).toBe(8192);
    expect(calls[0]!.options?.cacheRetention).toBe("none");
    // Model supports "off", so reasoning is undefined (explicitly disabled in Pi adapters)
    expect(calls[0]!.options?.reasoning).toBeUndefined();
  });

  it("uses explicit opt-in compactionModels first and falls back to ctx.model on failure", async () => {
    const config: LcmConfig = {
      ...getDefaultConfig(),
      compactionModels: [{ provider: "fast-cloud", id: "mini" }],
    };
    const fastModel: Model<any> = { provider: "fast-cloud", id: "mini", maxTokens: 8192 };
    const sessionModel: Model<any> = { provider: "local", id: "main", maxTokens: 8192 };

    const { ctx, calls } = makeMockCtx(
      sessionModel,
      async (model) => {
        if (model.provider === "fast-cloud") {
          return {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "503 overloaded",
            timestamp: Date.now(),
          };
        }
        return {
          role: "assistant",
          content: [{ type: "text", text: "Fallback session summary" }],
          stopReason: "stop",
          usage: makeUsage(30),
          timestamp: Date.now(),
        };
      },
      [fastModel],
    );

    const res = await callCompactionModel(ctx, config, "Prompt");
    expect(res.text).toBe("Fallback session summary");
    expect(calls.map((c) => c.model.provider)).toEqual(["fast-cloud", "local"]);
  });

  it("passes reasoning='minimal' and capped thinkingBudgets when model disallows 'off'", () => {
    const strictReasoningModel: Model<any> = {
      provider: "openai",
      id: "o3",
      reasoning: true,
      maxTokens: 16384,
      thinkingLevelMap: { off: null, minimal: "low" },
    };

    const opts = buildStreamOptions(strictReasoningModel, 4096);
    expect(opts.reasoning).toBe("minimal");
    expect(opts.thinkingBudgets).toEqual({ minimal: 512, low: 1024 });
    expect(opts.maxTokens).toBe(4096);
  });

  it("retries ONCE with increased maxTokens (8192) when thinking model returns empty text + non-empty thinking", async () => {
    const config = getDefaultConfig();
    const localThinkingModel: Model<any> = {
      provider: "local-openai",
      id: "qwen3-thinking",
      reasoning: true,
      maxTokens: 16384,
    };

    let attempt = 0;
    const { ctx, calls } = makeMockCtx(localThinkingModel, async (_model, opts) => {
      attempt++;
      if (attempt === 1) {
        return {
          role: "assistant",
          content: [{ type: "thinking", thinking: "Long internal reasoning..." }],
          stopReason: "length",
          usage: makeUsage(opts?.maxTokens ?? 4096, 4096),
          timestamp: Date.now(),
        };
      }
      return {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Brief thought." },
          { type: "text", text: "Recovered summary after higher cap." },
        ],
        stopReason: "stop",
        usage: makeUsage(1200, 800),
        timestamp: Date.now(),
      };
    });

    const res = await callCompactionModel(ctx, config, "Summarize chunk");
    expect(res.text).toBe("Recovered summary after higher cap.");
    expect(res.retried).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.options?.maxTokens).toBe(8192);
    expect(calls[1]!.options?.maxTokens).toBe(16384);
    expect(res.usage?.output).toBe(8192 + 1200);
  });

  it("does NOT retry on stopReason='error' or 'aborted' or toolCall", async () => {
    const config = getDefaultConfig();
    const model: Model<any> = { provider: "local", id: "m", maxTokens: 16384 };

    const errMock = makeMockCtx(model, async () => ({
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "connection reset",
      timestamp: Date.now(),
    }));
    await expect(callCompactionModel(errMock.ctx, config, "p")).rejects.toThrow("connection reset");
    expect(errMock.calls).toHaveLength(1);

    const toolMock = makeMockCtx(model, async () => ({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    }));
    await expect(callCompactionModel(toolMock.ctx, config, "p")).rejects.toThrow("tool call");
    expect(toolMock.calls).toHaveLength(1);
  });

  it("throws if retry STILL returns length-truncated or empty text (never persists broken summary)", async () => {
    const config = getDefaultConfig();
    const model: Model<any> = { provider: "local", id: "m", maxTokens: 16384 };

    const { ctx, calls } = makeMockCtx(model, async () => ({
      role: "assistant",
      content: [{ type: "thinking", thinking: "Still thinking..." }],
      stopReason: "length",
      usage: makeUsage(4096, 4096),
      timestamp: Date.now(),
    }));

    await expect(callCompactionModel(ctx, config, "p")).rejects.toThrow("hit token cap");
    expect(calls).toHaveLength(2);
  });
});

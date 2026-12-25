/**
 * Privacy-first LLM summarizer for LCM compaction.
 *
 * - Default compactionModels: [] -> strictly uses current session model (ctx.model).
 * - Uses ctx.modelRegistry.streamSimple() so keyless local providers (llama.cpp, Ollama, vLLM),
 *   OAuth, custom headers, and pi.registerProvider() all work seamlessly.
 * - Minimizes thinking/reasoning tokens via clampThinkingLevel(model, "off").
 * - Applies summarizerMaxTokens (default 8192) with a single protective retry up to 16384
 *   ONLY when stopReason === "length" or empty text after non-empty thinking.
 * - Immediately rejects error / aborted / toolCall responses without retrying.
 */

import type {
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
  ThinkingLevel,
  Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LcmConfig } from "../config.js";
import { clampThinkingLevel, uuidv7 } from "../host.js";

export interface SummarizeResult {
  text: string;
  usage?: Usage;
  modelId: string;
  retried: boolean;
}

const SUMMARIZER_SYSTEM_PROMPT =
  "You are a precise technical conversation summarizer. Output only the requested summary, nothing else. Never call tools.";

export function combineUsage(a?: Usage, b?: Usage): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: (a.input ?? 0) + (b.input ?? 0),
    output: (a.output ?? 0) + (b.output ?? 0),
    cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
    cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
    ...(a.reasoning !== undefined || b.reasoning !== undefined
      ? { reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0) }
      : {}),
    totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
    cost: {
      input: (a.cost?.input ?? 0) + (b.cost?.input ?? 0),
      output: (a.cost?.output ?? 0) + (b.cost?.output ?? 0),
      cacheRead: (a.cost?.cacheRead ?? 0) + (b.cost?.cacheRead ?? 0),
      cacheWrite: (a.cost?.cacheWrite ?? 0) + (b.cost?.cacheWrite ?? 0),
      total: (a.cost?.total ?? 0) + (b.cost?.total ?? 0),
    },
  };
}

/**
 * Resolve ordered candidate models:
 * - Explicit opt-in config.compactionModels first (empty by default).
 * - Current session model (ctx.model) last (and ONLY candidate by default).
 */
export function resolveCandidateModels(ctx: ExtensionContext, config: LcmConfig): Model<any>[] {
  const candidates: Model<any>[] = [];
  const seen = new Set<string>();

  for (const ref of config.compactionModels) {
    const model =
      ctx.modelRegistry?.find?.(ref.provider, ref.id) ??
      ctx.modelRegistry?.getAll?.().find((m) => m.provider === ref.provider && m.id === ref.id);
    if (!model) continue;
    const key = `${model.provider}/${model.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(model);
    }
  }

  if (ctx.model) {
    const key = `${ctx.model.provider}/${ctx.model.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(ctx.model);
    }
  }

  return candidates;
}

export function buildStreamOptions(
  model: Model<any>,
  maxTokens: number,
  signal?: AbortSignal,
): SimpleStreamOptions {
  const modelCap = typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : Infinity;
  const effectiveMaxTokens = Math.min(modelCap, maxTokens);

  const options: SimpleStreamOptions = {
    maxTokens: effectiveMaxTokens,
    cacheRetention: "none",
    sessionId: uuidv7(),
    ...(signal ? { signal } : {}),
  };

  if (model.reasoning) {
    const minLevel = clampThinkingLevel(model, "off");
    if (minLevel !== "off") {
      options.reasoning = minLevel as ThinkingLevel;
      options.thinkingBudgets = { minimal: 512, low: 1024 };
    }
    // When minLevel === "off", leave options.reasoning undefined so Pi providers
    // explicitly disable thinking where supported (enable_thinking: false / thinking: disabled).
  }

  return options;
}

function extractTextAndThinking(response: AssistantMessage): {
  text: string;
  hasThinking: boolean;
  hasToolCall: boolean;
} {
  const textParts: string[] = [];
  let hasThinking = false;
  let hasToolCall = false;

  for (const block of response.content ?? []) {
    if (block?.type === "text" && typeof (block as any).text === "string") {
      textParts.push((block as any).text);
    } else if (block?.type === "thinking" && typeof (block as any).thinking === "string" && (block as any).thinking.trim().length > 0) {
      hasThinking = true;
    } else if (block?.type === "toolCall") {
      hasToolCall = true;
    }
  }

  return {
    text: textParts.join("\n").trim(),
    hasThinking,
    hasToolCall,
  };
}

async function invokeModelOnce(
  ctx: ExtensionContext,
  model: Model<any>,
  prompt: string,
  maxTokens: number,
  signal?: AbortSignal,
): Promise<{ response: AssistantMessage; effectiveMaxTokens: number }> {
  const context: Context = {
    systemPrompt: SUMMARIZER_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: prompt }],
        timestamp: Date.now(),
      },
    ],
  };

  const options = buildStreamOptions(model, maxTokens, signal);
  const stream = ctx.modelRegistry.streamSimple(model, context, options);
  const response = await stream.result();
  return { response, effectiveMaxTokens: options.maxTokens ?? maxTokens };
}

async function summarizeWithSingleModel(
  ctx: ExtensionContext,
  model: Model<any>,
  prompt: string,
  config: LcmConfig,
  signal?: AbortSignal,
): Promise<SummarizeResult> {
  if (signal?.aborted) {
    throw new Error("Summarization aborted");
  }

  const first = await invokeModelOnce(ctx, model, prompt, config.summarizerMaxTokens, signal);
  const resp1 = first.response;
  let totalUsage: Usage | undefined = resp1.usage;

  if (resp1.stopReason === "aborted" || signal?.aborted) {
    throw new Error("Summarization aborted");
  }
  if (resp1.stopReason === "error") {
    throw new Error(resp1.errorMessage || `Summarization failed on ${model.provider}/${model.id}`);
  }

  const parsed1 = extractTextAndThinking(resp1);
  if (parsed1.hasToolCall) {
    throw new Error(`Summarizer model ${model.provider}/${model.id} attempted a tool call`);
  }

  const hitLength = resp1.stopReason === "length";
  const emptyAfterThinking =
    parsed1.text.length === 0 && (parsed1.hasThinking || (resp1.usage?.reasoning ?? 0) > 0);

  if (!hitLength && parsed1.text.length > 0) {
    return {
      text: parsed1.text,
      usage: totalUsage,
      modelId: `${model.provider}/${model.id}`,
      retried: false,
    };
  }

  // Protective single retry ONLY for length truncation or thinking exhausting output budget
  if (hitLength || emptyAfterThinking) {
    const modelCap =
      typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : 16384;
    const retryMaxTokens = Math.min(modelCap, Math.max(first.effectiveMaxTokens * 2, 8192));

    if (retryMaxTokens > first.effectiveMaxTokens && !signal?.aborted) {
      const second = await invokeModelOnce(ctx, model, prompt, retryMaxTokens, signal);
      const resp2 = second.response;
      totalUsage = combineUsage(totalUsage, resp2.usage);

      if (resp2.stopReason === "aborted" || signal?.aborted) {
        throw new Error("Summarization aborted");
      }
      if (resp2.stopReason === "error") {
        throw new Error(resp2.errorMessage || `Summarization retry failed on ${model.provider}/${model.id}`);
      }

      const parsed2 = extractTextAndThinking(resp2);
      if (parsed2.hasToolCall) {
        throw new Error(`Summarizer model ${model.provider}/${model.id} attempted a tool call on retry`);
      }
      if (resp2.stopReason === "length") {
        throw new Error(
          `Summarization hit token cap (${retryMaxTokens}) even after retry on ${model.provider}/${model.id}`,
        );
      }
      if (parsed2.text.length === 0) {
        throw new Error(`Summarizer returned empty summary after retry on ${model.provider}/${model.id}`);
      }

      return {
        text: parsed2.text,
        usage: totalUsage,
        modelId: `${model.provider}/${model.id}`,
        retried: true,
      };
    }
  }

  throw new Error(
    hitLength
      ? `Summarization hit token cap (${first.effectiveMaxTokens}) on ${model.provider}/${model.id}`
      : `Summarizer returned empty summary on ${model.provider}/${model.id}`,
  );
}

/**
 * Call the configured summarizer model(s), defaulting strictly to ctx.model.
 */
export async function callCompactionModel(
  ctx: ExtensionContext,
  config: LcmConfig,
  prompt: string,
  signal?: AbortSignal,
): Promise<SummarizeResult> {
  const candidates = resolveCandidateModels(ctx, config);
  if (candidates.length === 0) {
    throw new Error("No model available for compaction summarization");
  }

  let lastError: Error | null = null;
  for (const model of candidates) {
    try {
      return await summarizeWithSingleModel(ctx, model, prompt, config, signal);
    } catch (err: any) {
      if (signal?.aborted) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error("No model available for compaction summarization");
}

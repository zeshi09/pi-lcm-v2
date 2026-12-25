import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import extensionFactory from "../index.js";

describe("End-to-end pi-lcm-v2 extension integration", () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    delete process.env.LCM_DB_DIR;
    delete process.env.LCM_AUTO_COMPACT_TOKENS;
    delete process.env.LCM_LEAF_CHUNK_TOKENS;
    delete process.env.LCM_MIN_MESSAGES;
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it("runs full lifecycle: session_start -> static prompt section -> giant toolResult -> boundary auto-compact -> Drill-Down -> lcm_expand & lcm_grep(message_id)", async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-lcm-v2-e2e-"));
    process.env.LCM_DB_DIR = join(tmpDir, "db");
    process.env.LCM_AUTO_COMPACT_TOKENS = "140000";
    process.env.LCM_LEAF_CHUNK_TOKENS = "6000";
    process.env.LCM_MIN_MESSAGES = "4";

    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const tools = new Map<string, any>();

    const mockPi: any = {
      on: (event: string, fn: any) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
        return () => {};
      },
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: () => {},
      getSettings: () => ({
        compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1500 },
        lcm: {
          autoCompactEnabled: true,
          autoCompactTokens: 140000,
          leafChunkTokens: 6000,
          leafPassConcurrency: 1,
          minMessagesForCompaction: 4,
          compactionModels: [],
        },
      }),
    };

    extensionFactory(mockPi);

    const branch: SessionEntry[] = [];
    const seenPrompts: string[] = [];
    const localModel = {
      provider: "local-vllm",
      id: "qwen3-coder",
      reasoning: true,
      contextWindow: 262144,
      maxTokens: 16384,
    };

    const ctx: any = {
      cwd: tmpDir,
      model: localModel,
      isIdle: () => true,
      isProjectTrusted: () => true,
      ui: {
        notify: () => {},
        setStatus: () => {},
        custom: async () => {},
      },
      sessionManager: {
        getSessionId: () => "e2e-session-1",
        getSessionFile: () => join(tmpDir!, "session.jsonl"),
        getBranch: () => branch,
        getLeafId: () => branch[branch.length - 1]?.id ?? null,
        getEntries: () => branch,
      },
      modelRegistry: {
        find: () => undefined,
        getAll: () => [localModel],
        getAvailable: () => [localModel],
        streamSimple: (_model: any, context: any) => {
          const userText = context.messages[0].content[0].text;
          seenPrompts.push(userText);
          // Echo back any msg_id marker seen in the prompt so the agent sees it in the summary
          const idMatch = userText.match(/msg_id=([0-9a-f-]+)/);
          const idHint = idMatch ? ` (see msg_id=${idMatch[1]})` : "";
          return {
            result: async () => ({
              role: "assistant",
              content: [{ type: "text", text: `Summarized work including build logs${idHint}.` }],
              stopReason: "stop",
              usage: {
                input: 500,
                output: 60,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 560,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: Date.now(),
            }),
          };
        },
      },
      getContextUsage: () => ({ tokens: 145000, contextWindow: 262144, percent: 55.3 }),
      getSystemPrompt: () => "Base system prompt",
      compact: () => {
        throw new Error("ctx.compact() must NOT be called during boundary auto-compaction!");
      },
    };

    // 1. session_start
    for (const h of handlers.get("session_start") ?? []) {
      await h({ type: "session_start", reason: "startup" }, ctx);
    }

    // 2. before_agent_start injects static section["lcm"]
    const sysOpts = { sections: {} as Record<string, string> };
    for (const h of handlers.get("before_agent_start") ?? []) {
      await h({ type: "before_agent_start", systemPrompt: "Base", systemPromptOptions: sysOpts }, ctx);
    }
    expect(sysOpts.sections["lcm"]).toContain("Lossless Context Management");

    // 3. Stream messages including a 36 KB toolResult with a hidden middle secret
    const hiddenMiddle = "MIDDLE_HIDDEN_LINE: SECRET_ERROR_CODE_98765\n";
    const giantToolOutput =
      "START_OF_BUILD_LOG\n" +
      "info: compiling...\n".repeat(900) +
      hiddenMiddle +
      "info: linking...\n".repeat(900) +
      "END_OF_BUILD_LOG: FAILED";

    const rawMessages = [
      { id: "e1", msg: { role: "user", content: "Investigate build failure in core parser", timestamp: 1000 } },
      { id: "e2", msg: { role: "assistant", content: [{ type: "text", text: "Running build now." }], timestamp: 1001 } },
      {
        id: "e3",
        msg: {
          role: "toolResult",
          toolCallId: "tc-build",
          toolName: "bash",
          content: [{ type: "text", text: giantToolOutput }],
          timestamp: 1002,
        },
      },
      { id: "e4", msg: { role: "assistant", content: [{ type: "text", text: "Build failed, analyzing logs." }], timestamp: 1003 } },
      { id: "e5", msg: { role: "user", content: "Fix the parser and re-run tests", timestamp: 1004 } },
      { id: "e6", msg: { role: "assistant", content: [{ type: "text", text: "Applying fix in src/parser.ts now." + " ".repeat(6500) }], timestamp: 1005 } },
    ];

    for (const item of rawMessages) {
      branch.push({
        id: item.id,
        parentId: branch.length ? branch[branch.length - 1]!.id : null,
        type: "message",
        message: item.msg,
      });
      for (const h of handlers.get("message_end") ?? []) {
        await h({ type: "message_end", message: item.msg }, ctx);
      }
    }

    // 4. turn_end triggers boundary auto-compaction without aborting
    let boundaryResult: any;
    for (const h of handlers.get("turn_end") ?? []) {
      boundaryResult = await h(
        {
          type: "turn_end",
          turnIndex: 2,
          message: rawMessages[5]!.msg,
          toolResults: [],
          messageEntryId: "e6",
          toolResultEntryIds: [],
          outcome: "completed",
          entries: [],
        },
        ctx,
      );
    }

    expect(boundaryResult).toBeDefined();
    expect(boundaryResult.entries).toHaveLength(1);
    const draft = boundaryResult.entries[0];
    expect(draft.type).toBe("compaction");
    expect(draft.summary).toContain("### Summary IDs for Drill-Down");

    // Verify giant toolResult was smart-truncated (head + tail + msg_id) in summarizer prompt
    expect(seenPrompts.some((p) => p.includes("START_OF_BUILD_LOG") && p.includes("END_OF_BUILD_LOG: FAILED") && p.includes("msg_id="))).toBe(true);

    // 5. Extract summary ID from Drill-Down section and call lcm_expand(id)
    const drillSection = draft.summary.split("### Summary IDs for Drill-Down")[1]!;
    const summaryIdMatch = drillSection.match(/- ([0-9a-f-]+) \[D\d+ \| seq \d+-\d+\]:/);
    expect(summaryIdMatch).not.toBeNull();
    const summaryId = summaryIdMatch![1]!;

    const expandTool = tools.get("lcm_expand");
    const expanded = await expandTool.execute("x1", { summary_id: summaryId }, undefined, undefined, ctx);
    expect(expanded.content[0].text).toContain("Investigate build failure in core parser");

    // 6. Extract msg_id from summarizer prompt marker and recover hidden middle line via lcm_grep(message_id, query)
    const msgIdMatch = seenPrompts.join("\n").match(/msg_id=([0-9a-f-]+)/);
    expect(msgIdMatch).not.toBeNull();
    const toolMsgId = msgIdMatch![1]!;

    const grepTool = tools.get("lcm_grep");
    const recovered = await grepTool.execute(
      "g1",
      { message_id: toolMsgId, query: "SECRET_ERROR_CODE_98765" },
      undefined,
      undefined,
      ctx,
    );
    expect(recovered.content[0].text).toContain("SECRET_ERROR_CODE_98765");

    // 7. session_shutdown cleans up DB
    for (const h of handlers.get("session_shutdown") ?? []) {
      await h({ type: "session_shutdown", reason: "quit" }, ctx);
    }
  });
});

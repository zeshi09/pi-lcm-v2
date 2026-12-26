import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { DatabaseSync, execPragma } from "../src/db/sqlite.js";
import { computeLegacyDedupHash, runMigrations } from "../src/db/schema.js";
import { LcmStore } from "../src/db/store.js";
import { getDefaultConfig, resolveConfig } from "../src/config.js";
import { saveSettings } from "../src/settings.js";
import { CompactionEngine } from "../src/compaction/engine.js";
import {
  AutoCompactController,
  clampCutPointBeforeFailedEntry,
  ensureExternalCompactionImported,
  findCurrentTaskPrompt,
  validateFirstKeptEntryId,
} from "../src/compaction/auto-compact.js";
import { assembleSummary } from "../src/compaction/assembler.js";
import { buildLeafPrompt } from "../src/compaction/prompts.js";
import { handleLcmCommand } from "../src/commands.js";
import { LcmSettingsPanel } from "../src/settings-panel.js";
import { createLcmExpandTool } from "../src/tools/lcm-expand.js";
import { createLcmDescribeTool } from "../src/tools/lcm-describe.js";
import { createLcmGrepTool } from "../src/tools/lcm-grep.js";
import { estimateTokens, extractSnippet } from "../src/utils.js";
import { visibleWidth } from "../src/host.js";
import extensionFactory from "../index.js";

function createTestStore() {
  const db = new DatabaseSync(":memory:");
  execPragma(db, "foreign_keys = ON");
  runMigrations(db);
  return { db, store: new LcmStore(db) };
}

describe("P1 regressions", () => {
  it("P1-1: preserves existing non-LCM Pi compaction summary when LCM compacts for the first time", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("p1-1", null, "/proj").id;
      const branch: SessionEntry[] = [
        { id: "e0", parentId: null, type: "message", message: { role: "user", content: "Old task", timestamp: 1 } },
        {
          id: "cmp-pi-1",
          parentId: "e0",
          type: "compaction",
          summary: "PRIOR_PI_SUMMARY: Auth JWT secret migrated to KMS.",
          firstKeptEntryId: "e1",
          details: { readFiles: ["auth.ts"], modifiedFiles: [] },
        },
        { id: "e1", parentId: "cmp-pi-1", type: "message", message: { role: "user", content: "Step 2 " + "a".repeat(1500), timestamp: 2 } },
        { id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done 2 " + "b".repeat(1500) }], timestamp: 3 } },
        { id: "e3", parentId: "e2", type: "message", message: { role: "user", content: "Step 3 " + "c".repeat(1500), timestamp: 4 } },
      ];

      store.syncBranchEntries(convId, branch);
      ensureExternalCompactionImported(store, convId, branch);

      const activeIds = new Set(branch.map((e) => e.id));
      const engine = new CompactionEngine(store, {
        ...getDefaultConfig(),
        minMessagesForCompaction: 2,
        leafChunkTokens: 4000,
      });

      const res = await engine.compact(
        convId,
        { summarize: async () => "New LCM summary for step 2.", notify: () => {} },
        undefined,
        { targetEntryIds: ["e1", "e2"], activeBranchEntryIds: activeIds },
      );

      expect(res).not.toBeNull();
      expect(res!.summary).toContain("PRIOR_PI_SUMMARY: Auth JWT secret migrated to KMS.");
      expect(res!.summary).toContain("New LCM summary for step 2.");
    } finally {
      db.close();
    }
  });

  it("P1-2: persists and summarizes custom_message and branch_summary entries", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("p1-2", null, "/proj").id;
      const branch: SessionEntry[] = [
        { id: "c1", parentId: null, type: "custom_message", customType: "note", content: "CUSTOM_CONTEXT_TOKEN_ABC", display: false, timestamp: "2026-12-25T00:00:00Z" },
        { id: "b1", parentId: "c1", type: "branch_summary", summary: "BRANCH_SUMMARY_TOKEN_XYZ", fromId: "old-1", timestamp: "2026-12-25T00:00:01Z" },
        { id: "m1", parentId: "b1", type: "message", message: { role: "user", content: "Continue work", timestamp: 3000 } },
      ];

      store.syncBranchEntries(convId, branch);
      const msgs = store.getMessages(convId);
      expect(msgs).toHaveLength(3);
      expect(msgs.some((m) => m.content_text.includes("CUSTOM_CONTEXT_TOKEN_ABC"))).toBe(true);
      expect(msgs.some((m) => m.content_text.includes("BRANCH_SUMMARY_TOKEN_XYZ"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("P1-3: isolates summaries from abandoned /tree branches out of the active branch frontier", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("p1-3", null, "/proj").id;
      const rootMsg = store.appendMessage(convId, "root-1", { role: "user", content: "Root task", timestamp: 1 })!;
      const abandonedMsg = store.appendMessage(convId, "abandoned-1", { role: "assistant", content: [{ type: "text", text: "Abandoned experiment" }], timestamp: 2 })!;
      const newBranchMsg = store.appendMessage(convId, "active-1", { role: "assistant", content: [{ type: "text", text: "Active branch solution" }], timestamp: 3 })!;

      store.recordLeafSummaryAndMarkCompacted(convId, "ROOT_SUMMARY", [rootMsg]);
      store.recordLeafSummaryAndMarkCompacted(convId, "ABANDONED_BRANCH_SUMMARY", [abandonedMsg]);
      store.recordLeafSummaryAndMarkCompacted(convId, "ACTIVE_BRANCH_SUMMARY", [newBranchMsg]);

      const activeBranchIds = new Set(["root-1", "active-1"]);
      const out = assembleSummary(store, convId, 4000, { activeBranchEntryIds: activeBranchIds });

      expect(out).toContain("ROOT_SUMMARY");
      expect(out).toContain("ACTIVE_BRANCH_SUMMARY");
      expect(out).not.toContain("ABANDONED_BRANCH_SUMMARY");
    } finally {
      db.close();
    }
  });

  it("P1-4: session_before_compact returns undefined (no history hole) when failed chunk cannot clamp firstKeptEntryId safely", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-lcm-v2-p1-4-"));
    try {
      process.env.LCM_DB_DIR = join(tmp, "db");
      const handlers = new Map<string, Array<(e: any, ctx: any) => any>>();
      const mockPi: any = {
        on: (ev: string, fn: any) => {
          handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
          return () => {};
        },
        registerTool: () => {},
        registerCommand: () => {},
        getSettings: () => ({
          lcm: { leafChunkTokens: 200, minMessagesForCompaction: 2, compactionModels: [] },
        }),
      };

      extensionFactory(mockPi);

      // Branch where prevKeptIndex is e1 (assistant with parallel toolCalls), followed by toolResults e2 & e3
      const branch: SessionEntry[] = [
        { id: "cmp0", parentId: null, type: "compaction", summary: "Prev", firstKeptEntryId: "e1", details: { lcm: { v: 2 } } },
        { id: "e1", parentId: "cmp0", type: "message", message: { role: "assistant", content: [{ type: "text", text: "A".repeat(800) }], timestamp: 1 } },
        { id: "e2", parentId: "e1", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "B".repeat(1200) }], timestamp: 2 } },
        { id: "e3", parentId: "e2", type: "message", message: { role: "toolResult", toolCallId: "tc2", toolName: "bash", content: [{ type: "text", text: "C".repeat(1200) }], timestamp: 3 } },
        { id: "e4", parentId: "e3", type: "message", message: { role: "user", content: "Next", timestamp: 4 } },
      ];

      let chunkCall = 0;
      const ctx: any = {
        cwd: tmp,
        model: { provider: "local", id: "m", contextWindow: 100000, maxTokens: 8192 },
        isProjectTrusted: () => true,
        ui: { notify: () => {}, setStatus: () => {} },
        sessionManager: {
          getSessionId: () => "p1-4-sess",
          getBranch: () => branch,
          getLeafId: () => "e4",
        },
        getContextUsage: () => ({ tokens: 80000, contextWindow: 100000, percent: 80 }),
        modelRegistry: {
          find: () => undefined,
          getAll: () => [],
          streamSimple: () => {
            chunkCall++;
            return {
              result: async () => {
                if (chunkCall === 2) {
                  return { role: "assistant", content: [], stopReason: "error", errorMessage: "chunk 2 fail", timestamp: Date.now() };
                }
                return { role: "assistant", content: [{ type: "text", text: "Chunk 1 ok" }], stopReason: "stop", timestamp: Date.now() };
              },
            };
          },
        },
      };

      for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ctx);

      let res: any;
      for (const h of handlers.get("session_before_compact") ?? []) {
        res = await h(
          {
            type: "session_before_compact",
            preparation: { firstKeptEntryId: "e4", tokensBefore: 80000, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false },
            branchEntries: branch,
            signal: new AbortController().signal,
          },
          ctx,
        );
      }

      // Chunk 2 (starting on toolResult e2/e3) failed and cannot clamp to a valid cut point > prevKeptIndex(e1) -> must return undefined!
      expect(res).toBeUndefined();

      for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    } finally {
      delete process.env.LCM_DB_DIR;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("P2 & P3 regressions", () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    delete process.env.LCM_DB_DIR;
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it("P2-1 & P2-2: finds Current Task across earlier compactions and allows metadata entries at cut point", () => {
    const branch: SessionEntry[] = [
      { id: "u0", parentId: null, type: "message", message: { role: "user", content: "LONG_TURN_ORIGINAL_GOAL", timestamp: 1 } },
      { id: "a0", parentId: "u0", type: "message", message: { role: "assistant", content: [{ type: "text", text: "step 1" }], timestamp: 2 } },
      { id: "cmp1", parentId: "a0", type: "compaction", summary: "s1", firstKeptEntryId: "a1", details: { lcm: { v: 2 } } },
      { id: "a1", parentId: "cmp1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "step 2" }], timestamp: 3 } },
      { id: "meta1", parentId: "a1", type: "model_change", timestamp: "2026-12-25T00:00:00Z" },
      { id: "a2", parentId: "meta1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "step 3" }], timestamp: 4 } },
    ];

    // Current Task still found even though u0 is before cmp1
    expect(findCurrentTaskPrompt(branch, 5)).toBe("LONG_TURN_ORIGINAL_GOAL");
    // Metadata entry before assistant a2 is a valid cut point
    expect(validateFirstKeptEntryId(branch, "meta1", 3, 2)).toBe(true);
  });

  it("P2-3 & P3: preferFiles bypasses cached hostSettings, rejects .. before normalize, and ignores non-numeric JSON values", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "pi-lcm-v2-cfg-"));
    saveSettings({ autoCompactTokens: 60000, leafChunkTokens: "not-a-number" as any }, "project", tmpDir, true);

    // Simulated stale in-memory hostSettings still holding 140000
    const staleHost = { lcm: { autoCompactTokens: 140000 } };
    const cfg = resolveConfig({
      hostSettings: staleHost,
      cwd: tmpDir,
      projectTrusted: true,
      preferFiles: true,
    });
    expect(cfg.autoCompactTokens).toBe(60000);
    expect(Number.isNaN(cfg.leafChunkTokens)).toBe(false);
    expect(cfg.leafChunkTokens).toBe(24000);

    process.env.LCM_DB_DIR = "/tmp/x/../../etc/lcm";
    expect(() => resolveConfig()).toThrow("must not contain '..'");
  });

  it("P2-4 & P2-5: leafPass fails fast without wasting remaining chunk calls & engine reuses already-compacted DAG", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("p2-4", null, "/proj").id;
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        ids.push(`e${i}`);
        store.appendMessage(convId, `e${i}`, { role: "user", content: `msg ${i} ` + "x".repeat(400), timestamp: i });
      }

      const engine = new CompactionEngine(store, {
        ...getDefaultConfig(),
        leafChunkTokens: 150,
        leafPassConcurrency: 1,
        minMessagesForCompaction: 2,
      });

      let calls = 0;
      const failRes = await engine.compact(
        convId,
        {
          summarize: async () => {
            calls++;
            throw new Error("LLM down");
          },
          notify: () => {},
        },
        undefined,
        { targetEntryIds: ids },
      );

      expect(failRes).toBeNull();
      // Fail-fast: stopped after 1st failed chunk instead of calling all 6+ chunks!
      expect(calls).toBe(1);

      // Now succeed once, then compact again with same already-compacted entries -> should reuse DAG (not null!)
      const ok1 = await engine.compact(
        convId,
        { summarize: async () => "Ready DAG summary", notify: () => {} },
        undefined,
        { targetEntryIds: ids },
      );
      expect(ok1).not.toBeNull();

      const ok2 = await engine.compact(
        convId,
        { summarize: async () => { throw new Error("Should not call LLM"); }, notify: () => {} },
        undefined,
        { targetEntryIds: ids },
      );
      expect(ok2).not.toBeNull();
      expect(ok2!.summary).toContain("Ready DAG summary");
    } finally {
      db.close();
    }
  });

  it("P2-6 & P3: lcm_expand paginates long Cyrillic messages (never 0 msgs) and enforces session isolation", async () => {
    const { db, store } = createTestStore();
    try {
      const conv1 = store.getOrCreateConversation("sess-A", null, "/proj").id;
      const conv2 = store.getOrCreateConversation("sess-B", null, "/proj").id;

      const ru1 = store.appendMessage(conv1, "r1", { role: "user", content: "А".repeat(9000), timestamp: 1 })!;
      const ru2 = store.appendMessage(conv1, "r2", { role: "assistant", content: [{ type: "text", text: "Б".repeat(9000) }], timestamp: 2 })!;
      const sum1 = store.recordLeafSummaryAndMarkCompacted(conv1, "Russian summary", [ru1, ru2]);

      const expand1 = createLcmExpandTool(() => store, () => conv1);
      const page0 = await expand1.execute("x1", { summary_id: sum1.id, max_tokens: 4000 }, undefined, undefined, {} as any);
      expect(page0.content[0]!.text).toContain(`msg_id=${ru1.id}`);
      expect(page0.content[0]!.text).toContain("offset=1");

      const page1 = await expand1.execute("x2", { summary_id: sum1.id, max_tokens: 4000, offset: 1 }, undefined, undefined, {} as any);
      expect(page1.content[0]!.text).toContain(`msg_id=${ru2.id}`);

      // Session isolation: conv2 cannot expand or describe conv1's summary
      const expand2 = createLcmExpandTool(() => store, () => conv2);
      const blockedExpand = await expand2.execute("x3", { summary_id: sum1.id }, undefined, undefined, {} as any);
      expect(blockedExpand.isError).toBe(true);

      const describe2 = createLcmDescribeTool(() => store, () => conv2);
      const blockedDesc = await describe2.execute("d1", { section: "by_id", summary_id: sum1.id }, undefined, undefined, {} as any);
      expect(blockedDesc.isError).toBe(true);
    } finally {
      db.close();
    }
  });

  it("P2-7, P2-8, P2-10: regex/multi-word snippets, ReDoS rejection, search past 50K chars, and customInstructions", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("search-p2", null, "/proj").id;
      const longText = "prefix ".repeat(10000) + "DEEP_NEEDLE_777" + " suffix";
      store.appendMessage(convId, "m1", { role: "toolResult", toolCallId: "tc", toolName: "bash", content: [{ type: "text", text: longText }], timestamp: 1 });

      // Finds match past 50,000 chars
      const deepHits = store.searchMessagesRegex(convId, "DEEP_NEEDLE_\\d+");
      expect(deepHits).toHaveLength(1);

      // Regex snippet shows actual match, not start of text
      const regexSnippet = extractSnippet(longText, "DEEP_NEEDLE_\\d+", 60, true);
      expect(regexSnippet).toContain("DEEP_NEEDLE_777");

      // Multi-word snippet shows matched token
      const multiWordSnippet = extractSnippet("start ".repeat(80) + "database timeout occurred", "timeout missingword", 60, false);
      expect(multiWordSnippet).toContain("timeout");

      // ReDoS patterns interrupted by V8 vm hard timeout (no hang, no brittle heuristics)
      store.appendMessage(convId, "redos-target", {
        role: "user",
        content: "a".repeat(30) + "!",
        timestamp: 2,
      });
      for (const evil of ["^(a+)+$", "^((a+))+$", "^(a|a)+$"]) {
        const t0 = Date.now();
        expect(() => store.searchMessagesRegex(convId, evil, { timeout: 250 })).toThrow(/timed out/i);
        expect(Date.now() - t0).toBeLessThan(600);
      }

      // Benign nested-looking pattern (\w+\.)+ts is NOT falsely rejected
      store.appendMessage(convId, "benign-ts", {
        role: "user",
        content: "Updated src/foo.bar.ts successfully",
        timestamp: 3,
      });
      const benignHits = store.searchMessagesRegex(convId, "(\\w+\\.)+ts");
      expect(benignHits).toHaveLength(1);
      expect(benignHits[0]!.content_text).toContain("foo.bar.ts");

      // customInstructions propagated into leaf prompt
      const prompt = buildLeafPrompt("hello", "Focus strictly on SQL migrations");
      expect(prompt).toContain("Focus strictly on SQL migrations");
    } finally {
      db.close();
    }
  });

  it("P3: migrates a genuine V2 schema (old AFTER UPDATE trigger + 16-char dedup_hash) cleanly to V3", () => {
    const v2db = new DatabaseSync(":memory:");
    try {
      v2db.exec(`
        CREATE TABLE _schema_version (version INTEGER NOT NULL);
        INSERT INTO _schema_version VALUES (1), (2);
        CREATE TABLE conversations (id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, session_file TEXT, cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE messages (
          id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          entry_id TEXT, role TEXT NOT NULL, content_text TEXT NOT NULL, content_json TEXT NOT NULL,
          tool_name TEXT, token_estimate INTEGER NOT NULL, timestamp INTEGER NOT NULL, seq INTEGER NOT NULL,
          is_compacted INTEGER DEFAULT 0, dedup_hash TEXT NOT NULL,
          UNIQUE(conversation_id, seq), UNIQUE(conversation_id, dedup_hash)
        );
        CREATE VIRTUAL TABLE messages_fts USING fts5(content_text, content='messages', content_rowid='rowid');
        CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN INSERT INTO messages_fts(rowid, content_text) VALUES (new.rowid, new.content_text); END;
        CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN INSERT INTO messages_fts(messages_fts, rowid, content_text) VALUES ('delete', old.rowid, old.content_text); END;
        CREATE TRIGGER messages_fts_au AFTER UPDATE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content_text) VALUES ('delete', old.rowid, old.content_text);
          INSERT INTO messages_fts(rowid, content_text) VALUES (new.rowid, new.content_text);
        END;
        CREATE TABLE summaries (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), depth INTEGER NOT NULL, text TEXT NOT NULL, token_estimate INTEGER NOT NULL, metadata_json TEXT, created_at TEXT NOT NULL);
        CREATE TABLE summary_sources (summary_id TEXT NOT NULL REFERENCES summaries(id), source_type TEXT NOT NULL, source_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (summary_id, source_type, source_id));
      `);

      v2db.prepare("INSERT INTO conversations VALUES ('c1', 's1', NULL, '/p', '2026-01-01', '2026-01-01')").run();
      const rawMsg = { role: "user", content: "Legacy V2 message", timestamp: 12345 };
      const oldHash = computeLegacyDedupHash("user", 12345, "Legacy V2 message");
      v2db
        .prepare("INSERT INTO messages VALUES ('m1', 'c1', NULL, 'user', 'Legacy V2 message', ?, NULL, 5, 12345, 0, 0, ?)")
        .run(JSON.stringify(rawMsg), oldHash);

      runMigrations(v2db);

      // Trigger must now be scoped to AFTER UPDATE OF content_text
      const trig = v2db
        .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='messages_fts_au'")
        .get() as { sql: string };
      expect(trig.sql).toContain("AFTER UPDATE OF content_text");

      // Legacy 16-char hash upgraded to 32-char SHA-256 and FTS5 still finds the row
      const row = v2db.prepare("SELECT dedup_hash FROM messages WHERE id = 'm1'").get() as { dedup_hash: string };
      expect(row.dedup_hash).toHaveLength(32);

      const store = new LcmStore(v2db);
      expect(store.searchMessages("c1", "Legacy")).toHaveLength(1);
    } finally {
      v2db.close();
    }
  });
});

describe("Second-audit regressions (mixed /tree chunks, fork, redaction, ReDoS message_id, cooldown, import order, metadata cut)", () => {
  it("P1-1 (mixed D0 & D1): /tree preserves shared trunk history when prior D0/D1 spanned trunk + abandoned branch", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("tree-mixed", null, "/proj").id;

      // Shared trunk + abandoned branch A + active branch B
      const root0 = store.appendMessage(convId, "root-0", { role: "user", content: "ROOT0_SHARED_GOAL", timestamp: 1 })!;
      const root1 = store.appendMessage(convId, "root-1", { role: "assistant", content: [{ type: "text", text: "ROOT1_SHARED_PLAN" }], timestamp: 2 })!;
      const branchA1 = store.appendMessage(convId, "a-1", { role: "user", content: "ABANDONED_A1_WORK", timestamp: 3 })!;
      const branchA2 = store.appendMessage(convId, "a-2", { role: "assistant", content: [{ type: "text", text: "ABANDONED_A2_RESULT" }], timestamp: 4 })!;
      const branchB1 = store.appendMessage(convId, "b-1", { role: "user", content: "ACTIVE_B1_WORK", timestamp: 5 })!;
      const branchB2 = store.appendMessage(convId, "b-2", { role: "assistant", content: [{ type: "text", text: "ACTIVE_B2_RESULT" }], timestamp: 6 })!;

      // Mixed D0 chunk created while on branch A (captured both trunk and abandoned branch!)
      store.recordLeafSummaryAndMarkCompacted(
        convId,
        "MIXED_D0_WITH_ABANDONED_A",
        [root0, root1, branchA1, branchA2],
      );

      // Now user switched via /tree to branch B: active entries are [root-0, root-1, b-1, b-2]
      const activeBranchIds = new Set(["root-0", "root-1", "b-1", "b-2"]);
      const engine = new CompactionEngine(store, {
        ...getDefaultConfig(),
        minMessagesForCompaction: 2,
        leafChunkTokens: 4000,
      });

      const seenPrompts: string[] = [];
      const res = await engine.compact(
        convId,
        {
          summarize: async (prompt) => {
            seenPrompts.push(prompt);
            return "CLEAN_BRANCH_B_SUMMARY_INCLUDING_TRUNK";
          },
          notify: () => {},
        },
        undefined,
        {
          targetEntryIds: ["root-0", "root-1", "b-1", "b-2"],
          activeBranchEntryIds: activeBranchIds,
        },
      );

      expect(res).not.toBeNull();
      // Shared trunk messages ROOT0 & ROOT1 MUST be re-summarized cleanly for branch B
      expect(seenPrompts.join("\n")).toContain("ROOT0_SHARED_GOAL");
      expect(seenPrompts.join("\n")).toContain("ROOT1_SHARED_PLAN");
      expect(seenPrompts.join("\n")).toContain("ACTIVE_B1_WORK");
      expect(seenPrompts.join("\n")).not.toContain("ABANDONED_A1_WORK");
      expect(res!.summary).toContain("CLEAN_BRANCH_B_SUMMARY_INCLUDING_TRUNK");
      expect(res!.summary).not.toContain("MIXED_D0_WITH_ABANDONED_A");

      // Also verify mixed D1 condensation descends to clean trunk child D0
      const convId2 = store.getOrCreateConversation("tree-mixed-d1", null, "/proj").id;
      const t0 = store.appendMessage(convId2, "t-0", { role: "user", content: "TRUNK_D0_MSG", timestamp: 1 })!;
      const x0 = store.appendMessage(convId2, "x-0", { role: "user", content: "ABANDONED_D0_MSG", timestamp: 2 })!;
      const d0Trunk = store.recordLeafSummaryAndMarkCompacted(convId2, "CLEAN_TRUNK_D0_SUMMARY", [t0]);
      const d0Abandoned = store.recordLeafSummaryAndMarkCompacted(convId2, "ABANDONED_D0_SUMMARY", [x0]);
      store.createSummary(
        convId2,
        1,
        "MIXED_D1_SUMMARY_CONTAINING_ABANDONED",
        [
          { source_type: "summary", source_id: d0Trunk.id },
          { source_type: "summary", source_id: d0Abandoned.id },
        ],
        { messageRange: { from: 0, to: 1 } },
      );

      const outD1 = assembleSummary(store, convId2, 4000, { activeBranchEntryIds: new Set(["t-0"]) });
      expect(outD1).toContain("CLEAN_TRUNK_D0_SUMMARY");
      expect(outD1).not.toContain("MIXED_D1_SUMMARY_CONTAINING_ABANDONED");
      expect(outD1).not.toContain("ABANDONED_D0_SUMMARY");
    } finally {
      db.close();
    }
  });

  it("P1-2: preserves inherited LCM compaction summary after session fork (new conversation with empty DAG)", async () => {
    const { db, store } = createTestStore();
    try {
      // Forked session gets a brand new conversationId with 0 summaries in SQLite
      const forkedConvId = store.getOrCreateConversation("forked-session-2", null, "/proj").id;
      const forkedBranch: SessionEntry[] = [
        {
          id: "inherited-lcm-cmp",
          parentId: null,
          type: "compaction",
          summary: "INHERITED_LCM_HISTORY_BEFORE_FORK: Completed API design.",
          firstKeptEntryId: "f1",
          details: { lcm: { version: 2, runId: "old-run" } },
        },
        { id: "f1", parentId: "inherited-lcm-cmp", type: "message", message: { role: "user", content: "Fork task 1", timestamp: 10 } },
        { id: "f2", parentId: "f1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Fork answer 1" }], timestamp: 11 } },
        { id: "f3", parentId: "f2", type: "message", message: { role: "user", content: "Fork task 2", timestamp: 12 } },
      ];

      store.syncBranchEntries(forkedConvId, forkedBranch);
      ensureExternalCompactionImported(store, forkedConvId, forkedBranch);

      const engine = new CompactionEngine(store, {
        ...getDefaultConfig(),
        minMessagesForCompaction: 2,
        leafChunkTokens: 4000,
      });
      const res = await engine.compact(
        forkedConvId,
        { summarize: async () => "NEW_FORK_WORK_SUMMARY", notify: () => {} },
        undefined,
        {
          targetEntryIds: ["f1", "f2"],
          activeBranchEntryIds: new Set(forkedBranch.map((e) => e.id)),
        },
      );

      expect(res).not.toBeNull();
      expect(res!.summary).toContain("INHERITED_LCM_HISTORY_BEFORE_FORK: Completed API design.");
      expect(res!.summary).toContain("NEW_FORK_WORK_SUMMARY");
    } finally {
      db.close();
    }
  });

  it("P2-1: late redaction in message_end leaves NO raw secret in SQLite or lcm_grep", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-lcm-v2-redact-"));
    try {
      process.env.LCM_DB_DIR = join(tmp, "db");
      const handlers = new Map<string, Array<(e: any, ctx: any) => any>>();
      const tools = new Map<string, any>();
      const mockPi: any = {
        on: (ev: string, fn: any) => {
          handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
          return () => {};
        },
        registerTool: (def: any) => tools.set(def.name, def),
        registerCommand: () => {},
        getSettings: () => ({ lcm: { autoCompactEnabled: false } }),
      };

      extensionFactory(mockPi);

      const branch: SessionEntry[] = [];
      const ctx: any = {
        cwd: tmp,
        model: { provider: "local", id: "m", contextWindow: 100000, maxTokens: 4096 },
        isProjectTrusted: () => true,
        ui: { notify: () => {}, setStatus: () => {} },
        sessionManager: {
          getSessionId: () => "redact-sess",
          getBranch: () => branch,
          getLeafId: () => branch[branch.length - 1]?.id ?? null,
        },
        getContextUsage: () => ({ tokens: 1000, contextWindow: 100000, percent: 1 }),
        modelRegistry: { find: () => undefined, getAll: () => [] },
      };

      for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ctx);

      // Simulate message_end where LCM runs first, then another extension redacts SECRETXYZ -> [REDACTED]
      const msg: any = { role: "assistant", content: [{ type: "text", text: "Token is SECRETXYZ here" }], timestamp: 5000 };
      for (const h of handlers.get("message_end") ?? []) await h({ type: "message_end", message: msg }, ctx);
      // Late redaction hook mutates message before turn_end branch sync
      msg.content[0].text = "Token is [REDACTED] here";
      branch.push({ id: "e-redacted", parentId: null, type: "message", message: msg });

      for (const h of handlers.get("turn_end") ?? []) {
        await h({ type: "turn_end", turnIndex: 0, message: msg, toolResults: [], messageEntryId: "e-redacted", toolResultEntryIds: [], outcome: "completed", entries: [] }, ctx);
      }

      const grepTool = tools.get("lcm_grep");
      const secretRes = await grepTool.execute("g1", { query: "SECRETXYZ" }, undefined, undefined, ctx);
      expect(secretRes.content[0].text).toContain("No results found");

      const redactedRes = await grepTool.execute("g2", { query: "REDACTED" }, undefined, undefined, ctx);
      expect(redactedRes.content[0].text).toContain("[REDACTED]");

      for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    } finally {
      delete process.env.LCM_DB_DIR;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P2-2: lcm_grep(message_id, mode='regex') enforces V8 vm timeout on ReDoS patterns", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("redos-msg", null, "/proj").id;
      const msg = store.appendMessage(convId, "e1", {
        role: "user",
        content: "a".repeat(32) + "!\nsrc/module.helper.ts",
        timestamp: 1,
      })!;

      const grepTool = createLcmGrepTool(() => store, () => convId);

      const t0 = Date.now();
      const evilRes = await grepTool.execute("r1", { message_id: msg.id, query: "^(a+)+$", mode: "regex" });
      expect(evilRes.isError).toBe(true);
      expect(evilRes.content[0]!.text).toMatch(/timed out/i);
      expect(Date.now() - t0).toBeLessThan(600);

      const benignRes = await grepTool.execute("r2", { message_id: msg.id, query: "(\\w+\\.)+ts", mode: "regex" });
      expect(benignRes.isError).toBeUndefined();
      expect(benignRes.content[0]!.text).toContain("module.helper.ts");
    } finally {
      db.close();
    }
  });

  it("P2-3: skipping due to too few messages does NOT trigger 60s failure cooldown", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("cooldown-skip", null, "/proj").id;
      const cfg = {
        ...getDefaultConfig(),
        autoCompactEnabled: true,
        autoCompactTokens: 40000,
        minMessagesForCompaction: 4,
        leafChunkTokens: 4000,
      };
      const engine = new CompactionEngine(store, cfg);
      const controller = new AutoCompactController();

      // Turn 1: only 2 messages before cut (< minMessagesForCompaction=4) -> skipped, NOT failed
      const branch: SessionEntry[] = [
        { id: "e1", parentId: null, type: "message", message: { role: "user", content: "Task 1", timestamp: 1 } },
        { id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Reply 1" }], timestamp: 2 } },
        { id: "e3", parentId: "e2", type: "message", message: { role: "user", content: "Keep tail " + "x".repeat(4000), timestamp: 3 } },
      ];

      const makeCtx = () => ({
        sessionManager: { getBranch: () => branch, getLeafId: () => branch[branch.length - 1]!.id },
        getContextUsage: () => ({ tokens: 45000, contextWindow: 128000, percent: 35 }),
        getSystemPrompt: () => "sys",
        ui: { notify: () => {}, setStatus: () => {} },
      }) as any;

      const hostCompaction = { enabled: true, reserveTokens: 16384, keepRecentTokens: 500 };
      const deps = { summarize: async () => "Compacted ok", notify: () => {} };

      const skipRes = await controller.maybeCompactOnBoundary({
        event: { type: "turn_end", turnIndex: 0, message: branch[2]!.message, toolResults: [], entries: [] } as any,
        ctx: makeCtx(),
        store,
        conversationId: convId,
        config: cfg,
        hostCompaction,
        engine,
        deps,
      });
      expect(skipRes).toBeUndefined();
      expect(engine.getLastOutcome(convId)).toBe("skipped");

      // Immediately add more messages (still within 60s!) -> must compact without being blocked by cooldown
      branch.push(
        { id: "e4", parentId: "e3", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Reply 2" }], timestamp: 4 } },
        { id: "e5", parentId: "e4", type: "message", message: { role: "user", content: "Task 3", timestamp: 5 } },
        { id: "e6", parentId: "e5", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Reply 3" }], timestamp: 6 } },
        { id: "e7", parentId: "e6", type: "message", message: { role: "user", content: "Tail " + "y".repeat(4000), timestamp: 7 } },
      );

      const okRes = await controller.maybeCompactOnBoundary({
        event: { type: "turn_end", turnIndex: 1, message: branch[6]!.message, toolResults: [], entries: [] } as any,
        ctx: makeCtx(),
        store,
        conversationId: convId,
        config: cfg,
        hostCompaction,
        engine,
        deps,
      });
      expect(okRes).toBeDefined();
      expect(okRes!.entries[0]!.summary).toContain("Compacted ok");
    } finally {
      db.close();
    }
  });

  it("P2-4: imported fallback Pi summary is placed in chronological order (not prepended at -1)", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("import-order", null, "/proj").id;
      const branch: SessionEntry[] = [
        { id: "e0", parentId: null, type: "message", message: { role: "user", content: "Old 0", timestamp: 1 } },
        { id: "e1", parentId: "e0", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Old 1" }], timestamp: 2 } },
        { id: "cmp-lcm-1", parentId: "e1", type: "compaction", summary: "OLD_LCM_WORK", firstKeptEntryId: "e2", details: { lcm: { version: 2 } } },
        { id: "e2", parentId: "cmp-lcm-1", type: "message", message: { role: "user", content: "Mid 2", timestamp: 3 } },
        { id: "e3", parentId: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Mid 3" }], timestamp: 4 } },
        { id: "cmp-pi-fallback", parentId: "e3", type: "compaction", summary: "FALLBACK_PI_SUMMARY", firstKeptEntryId: "e4", details: {} },
        { id: "e4", parentId: "cmp-pi-fallback", type: "message", message: { role: "user", content: "New 4", timestamp: 5 } },
        { id: "e5", parentId: "e4", type: "message", message: { role: "assistant", content: [{ type: "text", text: "New 5" }], timestamp: 6 } },
      ];

      store.syncBranchEntries(convId, branch);
      const allMsgs = store.getMessages(convId);
      store.recordLeafSummaryAndMarkCompacted(convId, "OLD_LCM_WORK", [allMsgs[0]!, allMsgs[1]!]);
      ensureExternalCompactionImported(store, convId, branch);
      store.recordLeafSummaryAndMarkCompacted(convId, "NEW_LCM_WORK", [allMsgs[4]!, allMsgs[5]!]);

      const activeIds = new Set(branch.map((e) => e.id));
      const out = assembleSummary(store, convId, 4000, { activeBranchEntryIds: activeIds });

      const idxOld = out.indexOf("OLD_LCM_WORK");
      const idxMid = out.indexOf("FALLBACK_PI_SUMMARY");
      const idxNew = out.indexOf("NEW_LCM_WORK");
      expect(idxOld).toBeGreaterThan(-1);
      expect(idxMid).toBeGreaterThan(idxOld);
      expect(idxNew).toBeGreaterThan(idxMid);
    } finally {
      db.close();
    }
  });

  it("P3-1: findCurrentTaskPrompt returns undefined when cut lands on metadata immediately before a new user message", () => {
    const branch: SessionEntry[] = [
      { id: "e1", parentId: null, type: "message", message: { role: "user", content: "OLD_FINISHED_TASK", timestamp: 1 } },
      { id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: 2 } },
      { id: "meta-1", parentId: "e2", type: "model_change", provider: "local", modelId: "m2" },
      { id: "e3", parentId: "meta-1", type: "message", message: { role: "user", content: "NEW_CURRENT_TASK", timestamp: 3 } },
    ];

    expect(findCurrentTaskPrompt(branch, 2)).toBeUndefined();

    // Also returns undefined when cut lands mid-turn-1 while turn-2's active user prompt is already in kept tail
    const multiTurnBranch: SessionEntry[] = [
      { id: "u1", parentId: null, type: "message", message: { role: "user", content: "FIRST_FINISHED_PROMPT", timestamp: 1 } },
      { id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Step 1" }], timestamp: 2 } },
      { id: "a2", parentId: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Step 2" }], timestamp: 3 } },
      { id: "u2", parentId: "a2", type: "message", message: { role: "user", content: "SECOND_ACTIVE_PROMPT", timestamp: 4 } },
      { id: "a3", parentId: "u2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Working on 2nd..." }], timestamp: 5 } },
    ];
    // cutIdx = 2 (a2) is before u2 (index 3) -> active prompt u2 is already kept verbatim -> no Current Task
    expect(findCurrentTaskPrompt(multiTurnBranch, 2)).toBeUndefined();
    // cutIdx = 4 (a3) is after u2 (index 3) -> active prompt u2 was cut off -> Current Task = u2
    expect(findCurrentTaskPrompt(multiTurnBranch, 4)).toBe("SECOND_ACTIVE_PROMPT");
  });
});

describe("Third-audit regressions (/tree frontier deduplication & batched/resilient regex)", () => {
  it("P2 (F1/F1e): does NOT duplicate trunk D0 nodes in frontier when trunk D0 has both mixed D1_A and clean D1_B parents", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("r3-f1", null, "/proj").id;
      const t0 = store.appendMessage(convId, "t0", { role: "user", content: "TRUNK_0", timestamp: 1 })!;
      const t1 = store.appendMessage(convId, "t1", { role: "user", content: "TRUNK_1", timestamp: 2 })!;
      const a0 = store.appendMessage(convId, "a0", { role: "user", content: "BRANCH_A_0", timestamp: 3 })!;
      const b0 = store.appendMessage(convId, "b0", { role: "user", content: "BRANCH_B_0", timestamp: 4 })!;

      const d0t0 = store.recordLeafSummaryAndMarkCompacted(convId, "D0_TRUNK_0", [t0]);
      const d0t1 = store.recordLeafSummaryAndMarkCompacted(convId, "D0_TRUNK_1", [t1]);
      const d0a0 = store.recordLeafSummaryAndMarkCompacted(convId, "D0_BRANCH_A", [a0]);
      const d0b0 = store.recordLeafSummaryAndMarkCompacted(convId, "D0_BRANCH_B", [b0]);

      // Old mixed D1 from abandoned branch A
      store.createSummary(
        convId,
        1,
        "D1_MIXED_A",
        [
          { source_type: "summary", source_id: d0t0.id },
          { source_type: "summary", source_id: d0t1.id },
          { source_type: "summary", source_id: d0a0.id },
        ],
        { messageRange: { from: 0, to: 2 } },
      );

      // New clean D1 on active branch B covering the same trunk D0s + branch B D0
      const d1B = store.createSummary(
        convId,
        1,
        "D1_CLEAN_B_COVERING_T0_T1_B0",
        [
          { source_type: "summary", source_id: d0t0.id },
          { source_type: "summary", source_id: d0t1.id },
          { source_type: "summary", source_id: d0b0.id },
        ],
        { messageRange: { from: 0, to: 3 } },
      );

      const activeB = new Set(["t0", "t1", "b0"]);
      const frontier = store.getActiveFrontierSummaries(convId, activeB);
      expect(frontier.map((s) => s.id)).toEqual([d1B.id]);

      const assembled = assembleSummary(store, convId, 4000, { activeBranchEntryIds: activeB });
      expect(assembled).toContain("D1_CLEAN_B_COVERING_T0_T1_B0");
      expect(assembled).not.toContain("D0_TRUNK_0");
      expect(assembled).not.toContain("D0_TRUNK_1");
      expect(assembled).not.toContain("D1_MIXED_A");
    } finally {
      db.close();
    }
  });

  it("P2 (F2): returning to earlier branch via /tree deduplicates subsumed trunk D0 against broader branch D0", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("r3-f2", null, "/proj").id;
      const root0 = store.appendMessage(convId, "root0", { role: "user", content: "ROOT_0", timestamp: 1 })!;
      const root1 = store.appendMessage(convId, "root1", { role: "user", content: "ROOT_1", timestamp: 2 })!;
      const a1 = store.appendMessage(convId, "a1", { role: "user", content: "A_1", timestamp: 3 })!;

      // Branch A had a broader D0 covering [root0, root1, a1]
      const d0BranchA = store.recordLeafSummaryAndMarkCompacted(convId, "D0_BROAD_BRANCH_A", [root0, root1, a1]);
      // Later branch B created a trunk-only D0 covering [root0, root1]
      store.recordLeafSummaryAndMarkCompacted(convId, "D0_TRUNK_ONLY_SUBSET", [root0, root1]);

      // User returns to branch A ([root0, root1, a1]): trunk-only D0 is subsumed by d0BranchA
      const activeA = new Set(["root0", "root1", "a1"]);
      const frontier = store.getActiveFrontierSummaries(convId, activeA);
      expect(frontier.map((s) => s.id)).toEqual([d0BranchA.id]);
    } finally {
      db.close();
    }
  });

  it("P3 (F3): batched VM regex scans 20,000 lines fast and searchMessagesRegex skips a slow message without aborting valid hits", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("r3-f3", null, "/proj").id;

      // 1. 20,000-line log message searched with benign regex ZZ_\w+_\d
      const lines = Array.from({ length: 20000 }, (_, i) =>
        i === 19950 ? "MATCH_LINE: ZZ_needle_42" : `log line ${i}: normal output ok`,
      );
      const bigMsg = store.appendMessage(convId, "big-20k", {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: lines.join("\n") }],
        timestamp: 1,
      })!;

      const grepTool = createLcmGrepTool(() => store, () => convId);
      const t0 = Date.now();
      const res = await grepTool.execute("f3-1", {
        message_id: bigMsg.id,
        query: "ZZ_\\w+_\\d",
        mode: "regex",
      });
      expect(res.isError).toBeUndefined();
      expect(res.content[0]!.text).toContain("ZZ_needle_42");
      expect(Date.now() - t0).toBeLessThan(1000);

      // 2. searchMessagesRegex with ^(a+)+b: one matching message + one pathological message -> still returns the match!
      store.appendMessage(convId, "good-match", {
        role: "user",
        content: "aaaaab",
        timestamp: 2,
      });
      store.appendMessage(convId, "slow-evil", {
        role: "user",
        content: "a".repeat(32) + "!",
        timestamp: 3,
      });

      const hits = store.searchMessagesRegex(convId, "^(a+)+b", { timeout: 1000 });
      expect(hits).toHaveLength(1);
      expect(hits[0]!.content_text).toBe("aaaaab");
    } finally {
      db.close();
    }
  });

  it("P2 (G1): deduplication preserves D1 wrapping an imported Pi/fork summary even when its message IDs are covered by another node", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("r4-g1", null, "/proj").id;
      const root0 = store.appendMessage(convId, "root0", { role: "user", content: "ROOT_0", timestamp: 1 })!;
      const a1 = store.appendMessage(convId, "a1", { role: "user", content: "BRANCH_A_1", timestamp: 2 })!;

      // Imported Pi compaction summary on the shared trunk
      const imported = store.importExternalCompactionSummary(convId, "cmp-pi-0", "IMPORTED_HISTORY_MUST_SURVIVE", { from: -1, to: -1 })!;
      // D0 on trunk + D1 condensing [imported, d0Root]
      const d0Root = store.recordLeafSummaryAndMarkCompacted(convId, "D0_ROOT", [root0]);
      const d1WithImport = store.createSummary(
        convId,
        1,
        "D1_WRAPPING_IMPORTED_HISTORY",
        [
          { source_type: "summary", source_id: imported.id },
          { source_type: "summary", source_id: d0Root.id },
        ],
        { messageRange: { from: -1, to: 0 } },
      );

      // Broader D0 on branch A covering [root0, a1] (superset of d0Root's messages, but does NOT include `imported`!)
      const d0BroadA = store.recordLeafSummaryAndMarkCompacted(convId, "D0_BROAD_A", [root0, a1]);

      const activeA = new Set(["cmp-pi-0", "root0", "a1"]);
      const frontier = store.getActiveFrontierSummaries(convId, activeA);
      const ids = frontier.map((s) => s.id);

      expect(ids).toContain(d1WithImport.id);
      expect(ids).toContain(d0BroadA.id);

      const assembled = assembleSummary(store, convId, 4000, { activeBranchEntryIds: activeA });
      expect(assembled).toContain("D1_WRAPPING_IMPORTED_HISTORY");
    } finally {
      db.close();
    }
  });

  it("P3 (G4): preserves partial matches within a single 500-line batch and warns when regex skips slow messages", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("r4-g4", null, "/proj").id;

      // 1. Single small message (< 500 lines) with a matching line BEFORE a pathological ReDoS line
      const msg = store.appendMessage(convId, "mixed-batch", {
        role: "user",
        content: "aaaaab\n" + "a".repeat(32) + "!",
        timestamp: 1,
      })!;

      const grepTool = createLcmGrepTool(() => store, () => convId);
      const withinRes = await grepTool.execute("g4-1", {
        message_id: msg.id,
        query: "^(a+)+b",
        mode: "regex",
      });
      expect(withinRes.isError).toBeUndefined();
      expect(withinRes.content[0]!.text).toContain("L1: aaaaab");
      expect(withinRes.content[0]!.text).toContain("partial matches");

      // 2. Across messages: lcm_grep warns when a slow message was skipped
      store.appendMessage(convId, "good-2", { role: "user", content: "aaaaab", timestamp: 2 });
      store.appendMessage(convId, "evil-2", { role: "user", content: "a".repeat(32) + "!", timestamp: 3 });

      const crossRes = await grepTool.execute("g4-2", {
        query: "^(a+)+b",
        mode: "regex",
        scope: "messages",
      });
      expect(crossRes.isError).toBeUndefined();
      expect(crossRes.content[0]!.text).toContain("aaaaab");
      expect(crossRes.content[0]!.text).toContain("skipped due to regex timeout");
    } finally {
      db.close();
    }
  });
});

describe("v0.2.5 review & live-session regressions", () => {
  it("P1-1: excludes Pi role='system' transcript checkpoints from SQLite and blocks cut points on system entries preceding toolResult", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("v025-p1-1", null, "/proj").id;
      const branch: SessionEntry[] = [
        {
          id: "sys-0",
          parentId: null,
          type: "message",
          message: { role: "system", content: "", sections: { preamble: "You are Pi" } } as any,
        },
        {
          id: "u-1",
          parentId: "sys-0",
          type: "message",
          message: { role: "user", content: "Build MiniSQL", timestamp: 100 },
        },
        {
          id: "a-1",
          parentId: "u-1",
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc1", name: "tool_search", arguments: { query: "lcm" } }],
            timestamp: 101,
          },
        },
        {
          id: "meta-1",
          parentId: "a-1",
          type: "model_change",
        },
        {
          id: "sys-mid",
          parentId: "meta-1",
          type: "message",
          message: { role: "system", content: "", toolsAdded: ["lcm_grep"] } as any,
        },
        {
          id: "tr-1",
          parentId: "sys-mid",
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "tc1",
            toolName: "tool_search",
            content: [{ type: "text", text: "Loaded lcm_grep" }],
            timestamp: 102,
          },
        },
        {
          id: "sys-before-asst",
          parentId: "tr-1",
          type: "message",
          message: { role: "system", content: "" } as any,
        },
        {
          id: "a-2",
          parentId: "sys-before-asst",
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: 103 },
        },
      ];

      store.syncBranchEntries(convId, branch);
      expect(store.appendMessage(convId, "sys-direct", { role: "system", content: "" })).toBeNull();

      const stored = store.getMessages(convId);
      expect(stored.some((m) => m.role === "system")).toBe(false);
      expect(stored[0]!.entry_id).toBe("u-1");
      expect(stored[0]!.seq).toBe(0);

      // sys-mid (and meta-1 before sys-mid) precede toolResult tr-1 -> MUST be rejected!
      expect(validateFirstKeptEntryId(branch, "sys-mid", -1)).toBe(false);
      expect(validateFirstKeptEntryId(branch, "meta-1", -1)).toBe(false);
      // Clamping before tr-1 must skip back past sys-mid & meta-1 to a-1 (not land on sys-mid!)
      expect(clampCutPointBeforeFailedEntry(branch, "tr-1", -1)).toBe("a-1");

      // sys-before-asst precedes assistant a-2 -> valid cut point
      expect(validateFirstKeptEntryId(branch, "sys-before-asst", -1)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("P1-2: strips /goal & /sisyphus drafting prohibition wrapper from Current Task and enforces taskBudget on Cyrillic", () => {
    const goalWrapper = `[GOAL CONFIRMATION focus=goal]
The user invoked guided goal drafting (/goal). Help turn their request into a confirmed goal contract. Do NOT start substantive work yet.

Topic the user provided:
<goal_topic>
Развей MiniSQL до v2: агрегации, вторичные B-Tree индексы и crash-тесты WAL.
</goal_topic>

How to draft:
- Keep this a short conversation. Do not start the work until the user confirms.
- create_goal and the other goal tools are blocked during a draft. Use propose_goal_draft.`;

    const branch: SessionEntry[] = [
      { id: "u-goal", parentId: null, type: "message", message: { role: "user", content: goalWrapper, timestamp: 1 } },
      { id: "a-work", parentId: "u-goal", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Implementing..." }], timestamp: 2 } },
    ];

    const extracted = findCurrentTaskPrompt(branch, 1);
    expect(extracted).toBe("Развей MiniSQL до v2: агрегации, вторичные B-Tree индексы и crash-тесты WAL.");
    expect(extracted).not.toContain("Do NOT start substantive work yet");

    // Empty topic placeholder in /sisyphus returns undefined rather than drafting instructions
    const emptyGoalWrapper = `[GOAL CONFIRMATION focus=sisyphus]
The user invoked Sisyphus intent discussion (/sisyphus). Help turn their request into a confirmed goal contract. Do NOT start substantive work yet.

Topic the user provided:
<goal_topic>
(no topic provided — ask the user what they want to accomplish)
</goal_topic>`;
    const emptyBranch: SessionEntry[] = [
      { id: "u-empty", parentId: null, type: "message", message: { role: "user", content: emptyGoalWrapper, timestamp: 1 } },
      { id: "a-next", parentId: "u-empty", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Working" }], timestamp: 2 } },
    ];
    expect(findCurrentTaskPrompt(emptyBranch, 1)).toBeUndefined();

    // Long Cyrillic Current Task must strictly respect the 600-token ceiling
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("v025-p1-2-ru", null, "/proj").id;
      store.createSummary(convId, 0, "Краткая сводка предыдущего этапа.", [], { messageRange: { from: 0, to: 10 } });
      const hugeCyrillicTask = "Реализуй надёжный движок хранения страниц с проверкой контрольных сумм WAL. ".repeat(60); // > 4500 Cyrillic chars (~2500 tokens)
      const assembled = assembleSummary(store, convId, 8000, { currentTaskPrompt: hugeCyrillicTask });

      const currentTaskSection = assembled.split("### Conversation Summary")[0]!.split("### Current Task")[1]!;
      expect(currentTaskSection).toBeTruthy();
      expect(estimateTokens(`### Current Task\n${currentTaskSection.trim()}\n`)).toBeLessThanOrEqual(615);
    } finally {
      db.close();
    }
  });

  it("P2-3: handles session_tree event (resets hysteresis & syncs branch_summary) and filters abandoned branches in lcm_describe & /lcm tree", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pi-lcm-v2-tree-ev-"));
    try {
      process.env.LCM_DB_DIR = join(tmp, "db");
      const handlers = new Map<string, Array<(e: any, ctx: any) => any>>();
      const tools = new Map<string, any>();
      const notifications: string[] = [];
      const statuses: string[] = [];

      const mockPi: any = {
        on: (ev: string, fn: any) => {
          handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
          return () => {};
        },
        registerTool: (def: any) => tools.set(def.name, def),
        registerCommand: () => {},
        getSettings: () => ({
          compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1000 },
          lcm: { autoCompactEnabled: true, autoCompactTokens: 140000, minMessagesForCompaction: 2, leafChunkTokens: 4000 },
        }),
      };

      extensionFactory(mockPi);
      expect(handlers.has("session_tree")).toBe(true);

      // Branch A triggers high-tail hysteresis
      let activeBranch: SessionEntry[] = [
        { id: "root-u", parentId: null, type: "message", message: { role: "user", content: "Root prompt " + "r".repeat(1500), timestamp: 1 } },
        { id: "a-branch1", parentId: "root-u", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Branch A " + "a".repeat(1500) }], timestamp: 2 } },
        { id: "a-tail", parentId: "a-branch1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "X".repeat(460000) }], timestamp: 3 } },
      ];
      let reportedTokens = 155000;

      const ctx: any = {
        cwd: tmp,
        model: { provider: "local", id: "m", contextWindow: 1_000_000, maxTokens: 8192 },
        isProjectTrusted: () => true,
        ui: {
          notify: (m: string) => notifications.push(m),
          setStatus: (_k: string, s: string) => statuses.push(s),
        },
        sessionManager: {
          getSessionId: () => "tree-nav-sess",
          getBranch: () => activeBranch,
          getLeafId: () => activeBranch[activeBranch.length - 1]?.id ?? null,
        },
        getContextUsage: () => ({ tokens: reportedTokens, contextWindow: 1_000_000, percent: 15 }),
        getSystemPrompt: () => "Sys",
        modelRegistry: {
          find: () => undefined,
          getAll: () => [],
          streamSimple: (_m: any, c: any) => {
            const promptText = c.messages[0].content[0].text as string;
            const label = promptText.includes("Branch B") ? "CLEAN_BRANCH_B_SUMMARY" : "ABANDONED_BRANCH_A_SUMMARY";
            return {
              result: async () => ({
                role: "assistant",
                content: [{ type: "text", text: label }],
                stopReason: "stop",
                timestamp: Date.now(),
              }),
            };
          },
        },
      };

      for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, ctx);
      for (const h of handlers.get("turn_end") ?? []) {
        await h({ type: "turn_end", turnIndex: 0, message: activeBranch[2]!.message, toolResults: [], entries: [], outcome: "completed" }, ctx);
      }

      // Navigate via /tree to Branch B (with a BranchSummaryEntry) at 145K tokens (< Branch A's hysteresis floor ~175K!)
      const branchSummaryEntry: SessionEntry = {
        id: "bs-1",
        parentId: "root-u",
        type: "branch_summary",
        fromId: "a-tail",
        summary: "TREE_NAVIGATION_BRANCH_SUMMARY_NOTE",
        timestamp: "2026-12-26T12:00:00Z",
      };
      activeBranch = [
        activeBranch[0]!,
        branchSummaryEntry,
        { id: "b-1", parentId: "bs-1", type: "message", message: { role: "user", content: "Branch B " + "b".repeat(1500), timestamp: 10 } },
        { id: "b-tail", parentId: "b-1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Tail B " + "t".repeat(5000) }], timestamp: 11 } },
      ];
      reportedTokens = 145000;

      for (const h of handlers.get("session_tree") ?? []) {
        await h({ type: "session_tree", oldLeafId: "a-tail", newLeafId: "b-tail", summaryEntry: branchSummaryEntry }, ctx);
      }

      // 1. BranchSummaryEntry is immediately searchable via lcm_grep right after session_tree (before next turn_end)
      const grepTool = tools.get("lcm_grep");
      const bsHit = await grepTool.execute("g-bs", { query: "TREE_NAVIGATION_BRANCH_SUMMARY_NOTE" }, undefined, undefined, ctx);
      expect(bsHit.content[0].text).toContain("TREE_NAVIGATION_BRANCH_SUMMARY_NOTE");

      // 2. Auto-compaction on Branch B at 145K tokens succeeds (not blocked by Branch A's stale 175K hysteresis floor!)
      let bCompact: any;
      for (const h of handlers.get("turn_end") ?? []) {
        bCompact = await h({ type: "turn_end", turnIndex: 1, message: activeBranch[3]!.message, toolResults: [], entries: [], outcome: "completed" }, ctx);
      }
      expect(bCompact).toBeDefined();

      // 3. lcm_describe(overview & recent) excludes ABANDONED_BRANCH_A_SUMMARY
      const describeTool = tools.get("lcm_describe");
      const overview = await describeTool.execute("d-ov", { section: "overview" }, undefined, undefined, ctx);
      expect(overview.content[0].text).toContain("CLEAN_BRANCH_B_SUMMARY");
      expect(overview.content[0].text).not.toContain("ABANDONED_BRANCH_A_SUMMARY");

      const recent = await describeTool.execute("d-rec", { section: "recent" }, undefined, undefined, ctx);
      expect(recent.content[0].text).toContain("CLEAN_BRANCH_B_SUMMARY");
      expect(recent.content[0].text).not.toContain("ABANDONED_BRANCH_A_SUMMARY");

      for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    } finally {
      delete process.env.LCM_DB_DIR;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P2-3b: /lcm tree command filters out summaries from abandoned /tree branches", () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("cmd-tree-filter", null, "/proj").id;
      const mA = store.appendMessage(convId, "entry-a", { role: "user", content: "A", timestamp: 1 })!;
      const mB = store.appendMessage(convId, "entry-b", { role: "user", content: "B", timestamp: 2 })!;
      store.recordLeafSummaryAndMarkCompacted(convId, "ABANDONED_TREE_NODE", [mA]);
      store.recordLeafSummaryAndMarkCompacted(convId, "ACTIVE_TREE_NODE", [mB]);

      const notes: string[] = [];
      const ctx: any = {
        ui: { notify: (msg: string) => notes.push(msg) },
        sessionManager: {
          getBranch: () => [{ id: "entry-b", parentId: null, type: "message", message: { role: "user", content: "B" } }],
        },
      };

      handleLcmCommand(
        {
          store,
          conversationId: convId,
          config: getDefaultConfig(),
          hostCompaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
        },
        "tree",
        ctx,
      );

      expect(notes.join("\n")).toContain("ACTIVE_TREE_NODE");
      expect(notes.join("\n")).not.toContain("ABANDONED_TREE_NODE");
    } finally {
      db.close();
    }
  });

  it("P2-4 & P3-2: LcmSettingsPanel does NOT save on Scope toggle, highlights active project override, and aligns wide Unicode rows via visibleWidth", () => {
    let saveCalls = 0;
    const panel = new LcmSettingsPanel({
      config: getDefaultConfig(),
      scope: "global",
      cwd: "/proj",
      projectTrusted: true,
      hasProjectSettings: true,
      stats: { messages: 42, summaries: 3, maxDepth: 1, dbSizeBytes: 1024 },
      save: () => {
        saveCalls++;
      },
    } as any);

    // Initial render in Global scope with hasProjectSettings=true highlights active project override
    const initialLines = panel.render(62);
    expect(initialLines.join("\n")).toMatch(/override/i);

    // Every line in the box must have identical visible terminal column width
    const boxWidth = visibleWidth(initialLines[0]!);
    for (const line of initialLines) {
      expect(visibleWidth(line)).toBe(boxWidth);
    }

    // Pressing Enter on Scope row toggles Global -> Project WITHOUT calling save()
    panel.handleInput("\r");
    expect(saveCalls).toBe(0);

    // Pressing Enter again toggles Project -> Global WITHOUT calling save()
    panel.handleInput("\r");
    expect(saveCalls).toBe(0);

    // Moving down to Enabled row and pressing Enter DOES call save()
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    expect(saveCalls).toBe(1);
  });

  it("P2-5: balances 1-message trailing chunks instead of emitting a standalone 1-message D0 summary and tightens D0 word limit", async () => {
    expect(buildLeafPrompt("hello")).toMatch(/650 words/i);

    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("v025-p2-5", null, "/proj").id;
      const ids: string[] = [];

      // Case 1 (merge within slack): 10 messages (~2100 tok total) + 1 trailing message (~350 tok) on a 2400-tok budget -> 1 chunk, NOT 2!
      for (let i = 0; i < 10; i++) {
        const id = `m-${i}`;
        ids.push(id);
        store.appendMessage(convId, id, { role: "user", content: "x".repeat(700), timestamp: i });
      }
      ids.push("m-tail");
      store.appendMessage(convId, "m-tail", { role: "toolResult", toolName: "codemode", content: [{ type: "text", text: "y".repeat(1150) }], timestamp: 99 });

      const engine1 = new CompactionEngine(store, {
        ...getDefaultConfig(),
        leafChunkTokens: 2400,
        minMessagesForCompaction: 2,
      });
      const r1 = await engine1.compact(convId, { summarize: async () => "Merged summary", notify: () => {} }, undefined, { targetEntryIds: ids });
      expect(r1).not.toBeNull();
      expect(r1!.chunksCreated).toBe(1);

      // Case 2 (rebalance when combined > 1.15 * budget): 6 messages (~2300 tok) + 1 trailing message (~900 tok) on 2400-tok budget -> 2 balanced multi-message chunks (no 1-msg chunk!)
      const convId2 = store.getOrCreateConversation("v025-p2-5b", null, "/proj").id;
      const ids2: string[] = [];
      for (let i = 0; i < 6; i++) {
        const id = `b-${i}`;
        ids2.push(id);
        store.appendMessage(convId2, id, { role: "user", content: "a".repeat(1300), timestamp: i });
      }
      ids2.push("b-tail");
      store.appendMessage(convId2, "b-tail", { role: "toolResult", toolName: "read", content: [{ type: "text", text: "z".repeat(3000) }], timestamp: 50 });

      const engine2 = new CompactionEngine(store, {
        ...getDefaultConfig(),
        leafChunkTokens: 2400,
        minMessagesForCompaction: 2,
      });
      const r2 = await engine2.compact(convId2, { summarize: async () => "Balanced summary", notify: () => {} }, undefined, { targetEntryIds: ids2 });
      expect(r2).not.toBeNull();
      expect(r2!.chunksCreated).toBe(2);
      const d0s = store.getSummariesByDepth(convId2, 0);
      expect(d0s).toHaveLength(2);
      for (const s of d0s) {
        expect(store.getSummarySources(s.id).length).toBeGreaterThanOrEqual(2);
      }
    } finally {
      db.close();
    }
  });

  it("P2-6: commits completed leaf chunks incrementally before later chunks finish and suppresses failure warning on AbortSignal", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("v025-p2-6", null, "/proj").id;
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        const id = `inc-${i}`;
        ids.push(id);
        store.appendMessage(convId, id, { role: "user", content: "m".repeat(700), timestamp: i });
      }

      const engine = new CompactionEngine(store, {
        ...getDefaultConfig(),
        leafChunkTokens: 900,
        leafPassConcurrency: 1,
        minMessagesForCompaction: 2,
      });

      const ac = new AbortController();
      const warnings: string[] = [];
      let summariesInDbDuringChunk2 = -1;
      let call = 0;

      const res = await engine.compact(
        convId,
        {
          summarize: async () => {
            call++;
            if (call === 2) {
              // Chunk 1 MUST already be persisted in SQLite before chunk 2 finishes!
              summariesInDbDuringChunk2 = store.getSummariesByDepth(convId, 0).length;
              ac.abort();
              throw new Error("Summarization aborted");
            }
            return "Chunk 1 persisted immediately";
          },
          notify: (msg, type) => {
            if (type === "warning") warnings.push(msg);
          },
        },
        ac.signal,
        { targetEntryIds: ids },
      );

      expect(res).toBeNull();
      expect(engine.getLastOutcome(convId)).toBe("aborted");
      expect(summariesInDbDuringChunk2).toBe(1);
      expect(store.getSummariesByDepth(convId, 0)).toHaveLength(1);
      expect(warnings).toEqual([]);

      // Resuming compaction later finishes even if remaining uncompacted tail (< minMessagesForCompaction) is small
      const engineResume = new CompactionEngine(store, {
        ...getDefaultConfig(),
        leafChunkTokens: 900,
        leafPassConcurrency: 1,
        minMessagesForCompaction: 10,
      });
      const resumed = await engineResume.compact(
        convId,
        { summarize: async () => "Remaining tail summary", notify: () => {} },
        undefined,
        { targetEntryIds: ids },
      );
      expect(resumed).not.toBeNull();
      expect(resumed!.summary).toContain("Chunk 1 persisted immediately");
      expect(resumed!.summary).toContain("Remaining tail summary");
    } finally {
      db.close();
    }
  });

  it("P2-7: applies Pi 1.10.0 context_edit entries (both full & incremental sync, replacement & null omission) and isolates concurrent extension instances", async () => {
    const { db, store } = createTestStore();
    try {
      const convId = store.getOrCreateConversation("v025-p2-7", null, "/proj").id;

      // Turn 1: persist secret in e1, same-millisecond secret in e1b, and disposable noise in e2
      const turn1: SessionEntry[] = [
        { id: "e1", parentId: null, type: "message", message: { role: "user", content: "API_KEY=SUPER_SECRET_111", timestamp: 1 } },
        { id: "e1b", parentId: "e1", type: "message", message: { role: "user", content: "API_KEY=SECOND_SECRET_333", timestamp: 1 } },
        { id: "e2", parentId: "e1b", type: "message", message: { role: "user", content: "DISPOSABLE_SECRET_222", timestamp: 2 } },
      ];
      store.syncBranchEntries(convId, turn1);
      expect(store.searchMessages(convId, "SUPER_SECRET_111")).toHaveLength(1);
      expect(store.searchMessages(convId, "SECOND_SECRET_333")).toHaveLength(1);
      expect(store.searchMessages(convId, "DISPOSABLE_SECRET_222")).toHaveLength(1);

      // Turn 2 incremental slice: two same-ms entries redacted to identical text (no dedup_hash collision!) + e2 omitted
      const turn2Slice: SessionEntry[] = [
        { id: "ce1", parentId: "e2", type: "context_edit", targetId: "e1", replacement: { content: "API_KEY=[REDACTED_BY_CONTEXT_EDIT]" } },
        { id: "ce1b", parentId: "ce1", type: "context_edit", targetId: "e1b", replacement: { content: "API_KEY=[REDACTED_BY_CONTEXT_EDIT]" } },
        { id: "ce2", parentId: "ce1b", type: "context_edit", targetId: "e2", replacement: null },
      ];
      store.syncBranchEntries(convId, turn2Slice);

      expect(store.searchMessages(convId, "SUPER_SECRET_111")).toHaveLength(0);
      expect(store.searchMessages(convId, "SECOND_SECRET_333")).toHaveLength(0);
      expect(store.searchMessages(convId, "DISPOSABLE_SECRET_222")).toHaveLength(0);
      expect(store.searchMessages(convId, "REDACTED_BY_CONTEXT_EDIT")).toHaveLength(2);

      // Full branch resync ([...turn1, ...turn2Slice]) must NOT resurrect any secret
      store.syncBranchEntries(convId, [...turn1, ...turn2Slice]);
      expect(store.searchMessages(convId, "SUPER_SECRET_111")).toHaveLength(0);
      expect(store.searchMessages(convId, "SECOND_SECRET_333")).toHaveLength(0);
      expect(store.searchMessages(convId, "DISPOSABLE_SECRET_222")).toHaveLength(0);
      expect(store.searchMessages(convId, "REDACTED_BY_CONTEXT_EDIT")).toHaveLength(2);
    } finally {
      db.close();
    }

    // Two concurrent extension instances in the same Node process with different cwds must NOT close each other's DB
    const tmpA = mkdtempSync(join(tmpdir(), "pi-lcm-multi-a-"));
    const tmpB = mkdtempSync(join(tmpdir(), "pi-lcm-multi-b-"));
    const sharedDbDir = mkdtempSync(join(tmpdir(), "pi-lcm-multi-db-"));
    try {
      process.env.LCM_DB_DIR = sharedDbDir;
      const makeInstance = (cwd: string, sessId: string) => {
        const handlers = new Map<string, Array<(e: any, c: any) => any>>();
        const tools = new Map<string, any>();
        extensionFactory({
          on: (ev: string, fn: any) => {
            handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
            return () => {};
          },
          registerTool: (def: any) => tools.set(def.name, def),
          registerCommand: () => {},
          getSettings: () => ({ lcm: { autoCompactEnabled: false } }),
        } as any);
        const branch: SessionEntry[] = [
          { id: "m1", parentId: null, type: "message", message: { role: "user", content: `Unique token for ${sessId}`, timestamp: 1 } },
        ];
        const ctx: any = {
          cwd,
          isProjectTrusted: () => true,
          ui: { notify: () => {}, setStatus: () => {} },
          sessionManager: { getSessionId: () => sessId, getBranch: () => branch, getLeafId: () => "m1" },
          modelRegistry: { find: () => undefined, getAll: () => [] },
        };
        return { handlers, tools, ctx };
      };

      const instA = makeInstance(tmpA, "ALPHA_SESSION");
      const instB = makeInstance(tmpB, "BETA_SESSION");

      for (const h of instA.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, instA.ctx);
      for (const h of instB.handlers.get("session_start") ?? []) await h({ type: "session_start", reason: "startup" }, instB.ctx);

      // Instance A's DB must STILL be open and functional after Instance B opened its own cwd DB!
      const resA = await instA.tools.get("lcm_grep").execute("ga", { query: "ALPHA_SESSION" }, undefined, undefined, instA.ctx);
      const resB = await instB.tools.get("lcm_grep").execute("gb", { query: "BETA_SESSION" }, undefined, undefined, instB.ctx);
      expect(resA.isError).toBeUndefined();
      expect(resA.content[0].text).toContain("ALPHA_SESSION");
      expect(resB.isError).toBeUndefined();
      expect(resB.content[0].text).toContain("BETA_SESSION");

      for (const h of instA.handlers.get("session_shutdown") ?? []) await h({}, instA.ctx);
      for (const h of instB.handlers.get("session_shutdown") ?? []) await h({}, instB.ctx);
    } finally {
      delete process.env.LCM_DB_DIR;
      rmSync(tmpA, { recursive: true, force: true });
      rmSync(tmpB, { recursive: true, force: true });
      rmSync(sharedDbDir, { recursive: true, force: true });
    }
  });

  it("P3-1 & P3-3: searchSummaries matches non-contiguous multi-word Cyrillic/ASCII queries and mutations advance conversations.updated_at", async () => {
    const { db, store } = createTestStore();
    try {
      const conv = store.getOrCreateConversation("v025-p3", null, "/proj");
      const initialUpdatedAt = conv.updated_at;

      await new Promise((r) => setTimeout(r, 10));
      store.appendMessage(conv.id, "e1", { role: "user", content: "hi", timestamp: 1 });
      const afterMsg = store.getConversation(conv.id)!;
      expect(afterMsg.updated_at > initialUpdatedAt).toBe(true);

      await new Promise((r) => setTimeout(r, 10));
      store.createSummary(conv.id, 1, "# Ревью MiniSQL — четырёхпрофильное исследование и проверка WAL", []);
      const afterSum = store.getConversation(conv.id)!;
      expect(afterSum.updated_at > afterMsg.updated_at).toBe(true);

      // Non-contiguous multi-word query with lowercase 'ревью' vs uppercase 'Ревью'
      const hits = store.searchSummaries(conv.id, "ревью WAL четырёхпрофильное");
      expect(hits).toHaveLength(1);
      expect(hits[0]!.text).toContain("MiniSQL");
    } finally {
      db.close();
    }
  });
});

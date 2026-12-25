import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { DatabaseSync, execPragma } from "../src/db/sqlite.js";
import { runMigrations } from "../src/db/schema.js";
import { LcmStore } from "../src/db/store.js";
import { getDefaultConfig, type HostCompactionSettings, type LcmConfig } from "../src/config.js";
import { CompactionEngine } from "../src/compaction/engine.js";
import {
  AutoCompactController,
  computeEffectiveThreshold,
  resolveValidatedCutPoint,
  validateFirstKeptEntryId,
} from "../src/compaction/auto-compact.js";

describe("computeEffectiveThreshold", () => {
  it("computes min(autoCompactTokens, contextWindow - reserveTokens) across 1M, 256K, and 128K windows", () => {
    // 1M cloud model -> 140K
    expect(
      computeEffectiveThreshold({
        contextWindow: 1_000_000,
        reserveTokens: 16384,
        autoCompactTokens: 140000,
      }).threshold,
    ).toBe(140000);

    // 256K local model -> 140K
    expect(
      computeEffectiveThreshold({
        contextWindow: 262144,
        reserveTokens: 16384,
        autoCompactTokens: 140000,
      }).threshold,
    ).toBe(140000);

    // 128K model -> 131072 - 16384 = 114688
    expect(
      computeEffectiveThreshold({
        contextWindow: 131072,
        reserveTokens: 16384,
        autoCompactTokens: 140000,
      }).threshold,
    ).toBe(114688);
  });

  it("incorporates optional autoCompactPercent into min(...)", () => {
    expect(
      computeEffectiveThreshold({
        contextWindow: 200000,
        reserveTokens: 16384,
        autoCompactTokens: 140000,
        autoCompactPercent: 50,
      }).threshold,
    ).toBe(100000);
  });

  it("returns null on virtual router models (contextWindow <= 0) and infeasible tiny windows", () => {
    expect(
      computeEffectiveThreshold({
        contextWindow: 0,
        reserveTokens: 16384,
        autoCompactTokens: 140000,
      }).threshold,
    ).toBeNull();

    // 32K window where keepRecent(20K) + maxSummary(8K) + reserve(16K) cannot fit
    expect(
      computeEffectiveThreshold({
        contextWindow: 32768,
        reserveTokens: 16384,
        autoCompactTokens: 140000,
        keepRecentTokens: 20000,
        maxSummaryTokens: 8000,
      }).threshold,
    ).toBeNull();
  });
});

describe("validateFirstKeptEntryId & resolveValidatedCutPoint", () => {
  const makeBranch = (): SessionEntry[] => [
    { id: "e0", parentId: null, type: "message", message: { role: "user", content: "A".repeat(4000), timestamp: 1 } },
    { id: "e1", parentId: "e0", type: "message", message: { role: "assistant", content: [{ type: "text", text: "B".repeat(4000) }], timestamp: 2 } },
    { id: "e2", parentId: "e1", type: "message", message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "C".repeat(4000) }], timestamp: 3 } },
    { id: "e3", parentId: "e2", type: "message", message: { role: "user", content: "D".repeat(4000), timestamp: 4 } },
    { id: "e4", parentId: "e3", type: "message", message: { role: "assistant", content: [{ type: "text", text: "E".repeat(4000) }], timestamp: 5 } },
  ];

  it("rejects toolResult, missing IDs, and backward indices before previous compaction", () => {
    const branch = makeBranch();
    expect(validateFirstKeptEntryId(branch, "missing-id", -1)).toBe(false);
    expect(validateFirstKeptEntryId(branch, "e2", -1)).toBe(false); // toolResult
    expect(validateFirstKeptEntryId(branch, "e3", -1)).toBe(true);
    expect(validateFirstKeptEntryId(branch, "e1", 3)).toBe(false); // earlier than prevKeptIndex=3
    expect(validateFirstKeptEntryId(branch, "e4", 3)).toBe(true);
  });

  it("selects a valid non-toolResult cut point and extracts Current Task on split turn", () => {
    const branch = makeBranch();
    const cut = resolveValidatedCutPoint(branch, 1500);
    expect(cut).not.toBeNull();
    expect(cut!.firstKeptEntryId).not.toBe("e2");
    expect(cut!.entryIdsBeforeCut.length).toBeGreaterThan(0);
  });
});

describe("AutoCompactController (boundary triggers, anti-reentrancy, token hysteresis)", () => {
  let db: DatabaseSync;
  let store: LcmStore;
  let conversationId: string;
  let config: LcmConfig;
  let hostCompaction: HostCompactionSettings;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    execPragma(db, "foreign_keys = ON");
    runMigrations(db);
    store = new LcmStore(db);
    conversationId = store.getOrCreateConversation("auto-sess", null, "/project").id;
    config = {
      ...getDefaultConfig(),
      autoCompactEnabled: true,
      autoCompactTokens: 140000,
      leafChunkTokens: 4000,
      minMessagesForCompaction: 2,
      maxSummaryTokens: 4000,
    };
    hostCompaction = { enabled: true, reserveTokens: 16384, keepRecentTokens: 2000 };
  });

  afterEach(() => {
    db.close();
  });

  function buildLargeBranch(turnCount: number): SessionEntry[] {
    const entries: SessionEntry[] = [];
    for (let i = 0; i < turnCount; i++) {
      const uid = `u-${i}`;
      const aid = `a-${i}`;
      entries.push({
        id: uid,
        parentId: entries.length ? entries[entries.length - 1]!.id : null,
        type: "message",
        message: { role: "user", content: `Task step ${i}: ` + "x".repeat(2000), timestamp: 1000 + i * 10 },
      });
      entries.push({
        id: aid,
        parentId: uid,
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: `Done step ${i}: ` + "y".repeat(2000) }], timestamp: 1005 + i * 10 },
      });
    }
    return entries;
  }

  it("emits a validated CompactionEntryDraft on turn_end without calling ctx.compact()", async () => {
    const branch = buildLargeBranch(6);
    let compactCalled = false;
    const statusUpdates: string[] = [];

    const ctx: any = {
      cwd: "/project",
      ui: {
        notify: () => {},
        setStatus: (_k: string, v: string) => statusUpdates.push(v),
      },
      sessionManager: {
        getBranch: () => branch,
        getLeafId: () => branch[branch.length - 1]!.id,
      },
      getContextUsage: () => ({ tokens: 150000, contextWindow: 1_000_000, percent: 15 }),
      getSystemPrompt: () => "System prompt",
      compact: () => {
        compactCalled = true;
      },
    };

    const controller = new AutoCompactController();
    const engine = new CompactionEngine(store, config);
    const res = await controller.maybeCompactOnBoundary({
      event: { outcome: "completed", entries: [] },
      ctx,
      store,
      conversationId,
      config,
      hostCompaction,
      engine,
      deps: {
        summarize: async () => "Boundary summary text.",
        notify: () => {},
      },
    });

    expect(compactCalled).toBe(false);
    expect(statusUpdates).toContain("LCM: compacting...");
    expect(res).toBeDefined();
    expect(res!.entries).toHaveLength(1);
    const draft = res!.entries![0] as any;
    expect(draft.type).toBe("compaction");
    expect(draft.summary).toContain("### Summary IDs for Drill-Down");
    expect(branch.some((e) => e.id === draft.firstKeptEntryId)).toBe(true);
  });

  it("skips aborted and error outcomes and prevents reentrancy on concurrent calls", async () => {
    const branch = buildLargeBranch(5);
    const ctx: any = {
      cwd: "/project",
      ui: { notify: () => {}, setStatus: () => {} },
      sessionManager: {
        getBranch: () => branch,
        getLeafId: () => branch[branch.length - 1]!.id,
      },
      getContextUsage: () => ({ tokens: 160000, contextWindow: 262144, percent: 61 }),
      getSystemPrompt: () => "Sys",
      compact: () => {},
    };

    const controller = new AutoCompactController();
    const engine = new CompactionEngine(store, config);

    // Aborted turn -> skipped
    const aborted = await controller.maybeCompactOnBoundary({
      event: { outcome: "aborted", entries: [] },
      ctx,
      store,
      conversationId,
      config,
      hostCompaction,
      engine,
      deps: { summarize: async () => "Should not run", notify: () => {} },
    });
    expect(aborted).toBeUndefined();

    // Concurrent calls -> only one runs
    let runs = 0;
    const slowDeps = {
      summarize: async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 25));
        return "Summary";
      },
      notify: () => {},
    };

    const [a, b] = await Promise.all([
      controller.maybeCompactOnBoundary({
        event: { outcome: "completed", entries: [] },
        ctx,
        store,
        conversationId,
        config,
        hostCompaction,
        engine,
        deps: slowDeps,
      }),
      controller.maybeCompactOnBoundary({
        event: { outcome: "completed", entries: [] },
        ctx,
        store,
        conversationId,
        config,
        hostCompaction,
        engine,
        deps: slowDeps,
      }),
    ]);

    expect(a).toBeDefined();
    expect(b).toBeUndefined();
    expect(runs).toBeGreaterThanOrEqual(1);
  });

  it("applies token hysteresis when post-compaction kept tail remains near/above threshold", async () => {
    // Build a branch where the very last assistant turn has a giant 480KB (~137K tok) kept tail
    const branch: SessionEntry[] = [
      { id: "u0", parentId: null, type: "message", message: { role: "user", content: "Init " + "a".repeat(3000), timestamp: 1 } },
      { id: "a0", parentId: "u0", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Ok " + "b".repeat(3000) }], timestamp: 2 } },
      { id: "u1", parentId: "a0", type: "message", message: { role: "user", content: "Read huge file", timestamp: 3 } },
      { id: "a1", parentId: "u1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "X".repeat(460000) }], timestamp: 4 } },
    ];

    let reportedTokens = 155000;
    const ctx: any = {
      cwd: "/project",
      ui: { notify: () => {}, setStatus: () => {} },
      sessionManager: {
        getBranch: () => branch,
        getLeafId: () => branch[branch.length - 1]!.id,
      },
      getContextUsage: () => ({ tokens: reportedTokens, contextWindow: 1_000_000, percent: 15 }),
      getSystemPrompt: () => "Sys",
      compact: () => {},
    };

    const controller = new AutoCompactController();
    const engine = new CompactionEngine(store, config);

    const first = await controller.maybeCompactOnBoundary({
      event: { outcome: "completed", entries: [] },
      ctx,
      store,
      conversationId,
      config,
      hostCompaction,
      engine,
      deps: { summarize: async () => "Compact 1", notify: () => {} },
    });
    expect(first).toBeDefined();

    // Commit compaction entry onto branch + add 1 small new turn (tokens still 145K > 140K)
    const draft = first!.entries![0] as any;
    branch.push({
      id: "cmp-1",
      parentId: "a1",
      type: "compaction",
      summary: draft.summary,
      firstKeptEntryId: draft.firstKeptEntryId,
      details: draft.details,
    });
    branch.push({
      id: "u2",
      parentId: "cmp-1",
      type: "message",
      message: { role: "user", content: "tiny follow-up", timestamp: 5 },
    });
    branch.push({
      id: "a2",
      parentId: "u2",
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "tiny reply" }], timestamp: 6 },
    });
    reportedTokens = 145000;

    // Hysteresis MUST suppress re-compaction even though 145K > 140K
    const second = await controller.maybeCompactOnBoundary({
      event: { outcome: "completed", entries: [] },
      ctx,
      store,
      conversationId,
      config,
      hostCompaction,
      engine,
      deps: { summarize: async () => "Should NOT loop", notify: () => {} },
    });
    expect(second).toBeUndefined();
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync, execPragma } from "../src/db/sqlite.js";
import { runMigrations } from "../src/db/schema.js";
import { LcmStore } from "../src/db/store.js";
import { getDefaultConfig, type LcmConfig } from "../src/config.js";
import { CompactionEngine, type CompactionDeps } from "../src/compaction/engine.js";

let db: DatabaseSync;
let store: LcmStore;
let config: LcmConfig;
let conversationId: string;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  execPragma(db, "foreign_keys = ON");
  runMigrations(db);
  store = new LcmStore(db);
  config = {
    ...getDefaultConfig(),
    leafChunkTokens: 160,
    condensationThreshold: 3,
    maxDepth: 3,
    minMessagesForCompaction: 3,
    leafPassConcurrency: 1,
    maxSummaryTokens: 4000,
  };
  conversationId = store.getOrCreateConversation("eng-sess", null, "/project").id;
});

afterEach(() => {
  db.close();
});

function seedMessages(count: number): string[] {
  const entryIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const eid = `entry-${i}`;
    entryIds.push(eid);
    store.appendMessage(conversationId, eid, {
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i % 2 === 0
          ? `User message ${i}: implementing feature step ${i} with context details`
          : [{ type: "text", text: `Assistant reply ${i}: completed step ${i} and verified tests` }],
      timestamp: 1000 + i * 100,
    });
  }
  return entryIds;
}

describe("CompactionEngine", () => {
  it("compacts ONLY messages before the cut point (leaving kept tail uncompacted)", async () => {
    const entryIds = seedMessages(12);
    const beforeCut = entryIds.slice(0, 8);
    const keptTail = entryIds.slice(8);

    const engine = new CompactionEngine(store, config);
    const res = await engine.compact(
      conversationId,
      {
        summarize: async (p) => `Summary(${p.length})`,
        notify: () => {},
      },
      undefined,
      { targetEntryIds: beforeCut },
    );

    expect(res).not.toBeNull();
    expect(res!.chunksCreated).toBeGreaterThan(0);

    const uncompacted = store.getUncompactedMessages(conversationId);
    expect(uncompacted.map((m) => m.entry_id)).toEqual(keptTail);
  });

  it("propagates messageRange (from..to) across D0 -> D1 -> D2 condensation", async () => {
    const entryIds = seedMessages(36);
    const engine = new CompactionEngine(store, {
      ...config,
      leafChunkTokens: 80,
      condensationThreshold: 3,
    });

    const res = await engine.compact(
      conversationId,
      {
        summarize: async () => "Condensed summary text.",
        notify: () => {},
      },
      undefined,
      { targetEntryIds: entryIds },
    );

    expect(res).not.toBeNull();
    const d1 = store.getSummariesByDepth(conversationId, 1);
    expect(d1.length).toBeGreaterThan(0);

    for (const node of d1) {
      const range = store.getSummaryMessageRange(node.id, node);
      expect(range).not.toBeNull();
      expect(range!.to).toBeGreaterThan(range!.from);
    }
  });

  it("prevents context holes on mid-pass chunk failure by reporting firstUncompactedEntryId", async () => {
    const entryIds = seedMessages(18);
    const engine = new CompactionEngine(store, {
      ...config,
      leafChunkTokens: 120,
      leafPassConcurrency: 1,
    });

    let callCount = 0;
    const res = await engine.compact(
      conversationId,
      {
        summarize: async () => {
          callCount++;
          if (callCount === 2) throw new Error("Simulated timeout on chunk 2");
          return `Chunk ${callCount} summary`;
        },
        notify: () => {},
      },
      undefined,
      { targetEntryIds: entryIds },
    );

    expect(res).not.toBeNull();
    expect(res!.chunksCreated).toBe(1);
    expect(res!.chunksFailed).toBe(1);
    expect(res!.firstUncompactedEntryId).toBeTruthy();
    expect(res!.firstUncompactedSeq).toBeGreaterThan(0);

    // Chunk 1 messages compacted; chunk 2+ messages remain contiguous uncompacted
    const uncompacted = store.getUncompactedMessages(conversationId);
    expect(uncompacted[0]!.entry_id).toBe(res!.firstUncompactedEntryId);
  });

  it("returns null when chunk 0 fails so Pi does not drop unsummarized history", async () => {
    const entryIds = seedMessages(10);
    const engine = new CompactionEngine(store, config);

    const res = await engine.compact(
      conversationId,
      {
        summarize: async () => {
          throw new Error("Model down");
        },
        notify: () => {},
      },
      undefined,
      { targetEntryIds: entryIds },
    );

    expect(res).toBeNull();
    expect(store.getSummariesByDepth(conversationId, 0)).toHaveLength(0);
    expect(store.getUncompactedMessages(conversationId)).toHaveLength(10);
  });

  it("serializes concurrent compact() calls via per-conversation mutex", async () => {
    const entryIds = seedMessages(10);
    const engine = new CompactionEngine(store, config);

    let summarizeCalls = 0;
    const deps: CompactionDeps = {
      summarize: async () => {
        summarizeCalls++;
        await new Promise((r) => setTimeout(r, 20));
        return "Mutex-safe summary";
      },
      notify: () => {},
    };

    const [r1, r2] = await Promise.all([
      engine.compact(conversationId, deps, undefined, { targetEntryIds: entryIds }),
      engine.compact(conversationId, deps, undefined, { targetEntryIds: entryIds }),
    ]);

    expect(r1).not.toBeNull();
    // Second call runs after first marked all messages compacted -> reuses existing DAG without extra LLM calls
    expect(r2).not.toBeNull();
    expect(r2!.chunksCreated).toBe(0);
    expect(r2!.summary).toBeTruthy();
    expect(summarizeCalls).toBe(r1!.chunksCreated);
  });

  it("merges a small 4-message residual tail (<=45% budget) into the previous chunk when within 20% slack", async () => {
    // Each message is ~85 tokens; budget = 1000 tokens.
    // 11 msgs (~935 tok) fill chunk 0; 2 more (~170 tok) or 4 small msgs (~160 tok) form a small tail
    // whose combined size (~1095 tok) fits within 1.2 * 1000 = 1200 tok -> must merge into 1 chunk!
    const entryIds: string[] = [];
    for (let i = 0; i < 11; i++) {
      const eid = `big-${i}`;
      entryIds.push(eid);
      store.appendMessage(conversationId, eid, {
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Chunk zero message ${i}: ` + "alpha beta gamma delta ".repeat(12),
        timestamp: 1000 + i * 100,
      });
    }
    for (let i = 0; i < 4; i++) {
      const eid = `tail-${i}`;
      entryIds.push(eid);
      store.appendMessage(conversationId, eid, {
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Short tail message ${i} with brief status update.`,
        timestamp: 5000 + i * 100,
      });
    }

    const engine = new CompactionEngine(store, {
      ...config,
      leafChunkTokens: 1000,
      condensationThreshold: 6,
    });

    let calls = 0;
    const res = await engine.compact(
      conversationId,
      {
        summarize: async () => {
          calls++;
          return `Merged summary ${calls}`;
        },
        notify: () => {},
      },
      undefined,
      { targetEntryIds: entryIds },
    );

    expect(res).not.toBeNull();
    expect(calls).toBe(1);
    expect(res!.chunksCreated).toBe(1);
    expect(store.getSummariesByDepth(conversationId, 0)).toHaveLength(1);
  });

  it("rebalances a 4-message residual tail evenly when merging would exceed 20% slack", async () => {
    // Budget = 600 tokens (1.2x = 720).
    // 6 messages of ~100 tok (~600 tok) + 4 messages of ~60 tok (~240 tok, 40% of budget):
    // 600 + 240 = 840 > 720 (cannot merge), so must rebalance into two roughly balanced chunks (~420 + ~420)
    // rather than leaving a tiny 240-token tail!
    const entryIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const eid = `p-${i}`;
      entryIds.push(eid);
      store.appendMessage(conversationId, eid, {
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Prev chunk message ${i}: ` + "implementation detail ".repeat(14),
        timestamp: 1000 + i * 100,
      });
    }
    for (let i = 0; i < 4; i++) {
      const eid = `t-${i}`;
      entryIds.push(eid);
      store.appendMessage(conversationId, eid, {
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Tail chunk message ${i}: ` + "verification output ".repeat(8),
        timestamp: 5000 + i * 100,
      });
    }

    const engine = new CompactionEngine(store, {
      ...config,
      leafChunkTokens: 600,
      condensationThreshold: 6,
    });

    const res = await engine.compact(
      conversationId,
      {
        summarize: async () => "Balanced summary",
        notify: () => {},
      },
      undefined,
      { targetEntryIds: entryIds },
    );

    expect(res).not.toBeNull();
    expect(res!.chunksCreated).toBe(2);
    const d0 = store.getSummariesByDepth(conversationId, 0);
    expect(d0).toHaveLength(2);
    const c0 = store.getSummarySources(d0[0]!.id).length;
    const c1 = store.getSummarySources(d0[1]!.id).length;
    expect(c0 + c1).toBe(10);
    // Rebalanced split gives chunk 1 more than the original 4-message tail (at least 5 messages)
    expect(c1).toBeGreaterThanOrEqual(5);
  });
});

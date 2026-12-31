import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync, execPragma } from "../src/db/sqlite.js";
import { runMigrations } from "../src/db/schema.js";
import { LcmStore } from "../src/db/store.js";
import { assembleSummary } from "../src/compaction/assembler.js";
import { estimateTokens } from "../src/utils.js";

let db: DatabaseSync;
let store: LcmStore;
let conversationId: string;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  execPragma(db, "foreign_keys = ON");
  runMigrations(db);
  store = new LcmStore(db);
  conversationId = store.getOrCreateConversation("asm-sess", null, "/project").id;
});

afterEach(() => {
  db.close();
});

describe("assembleSummary (active DAG frontier + guaranteed Drill-Down budget)", () => {
  it("handles empty DAG gracefully", () => {
    const out = assembleSummary(store, conversationId, 4000);
    expect(out).toContain("Lossless Context Management");
    expect(out).toContain("0 summaries");
  });

  it("covers ALL 5 unconsumed D0 chunks in narrative when no D1 exists yet", () => {
    const chunks = [
      { seq: [0, 19], text: "Phase 1: initialized auth module and JWT signing." },
      { seq: [20, 39], text: "Phase 2: added Postgres connection pool and migrations." },
      { seq: [40, 59], text: "Phase 3: implemented Stripe webhook verification." },
      { seq: [60, 79], text: "Phase 4: fixed CORS preflight headers in API gateway." },
      { seq: [80, 99], text: "Phase 5: wrote integration tests for checkout flow." },
    ];

    const createdIds: string[] = [];
    for (const c of chunks) {
      const s = store.createSummary(conversationId, 0, c.text, [], {
        messageRange: { from: c.seq[0]!, to: c.seq[1]! },
      });
      createdIds.push(s.id);
    }

    const out = assembleSummary(store, conversationId, 4000);

    // Every single chunk must be represented in narrative (not just the 5th!)
    expect(out).toContain("Phase 1: initialized auth module");
    expect(out).toContain("Phase 2: added Postgres connection pool");
    expect(out).toContain("Phase 3: implemented Stripe webhook");
    expect(out).toContain("Phase 4: fixed CORS preflight");
    expect(out).toContain("Phase 5: wrote integration tests");

    // Drill-down section must list all 5 IDs with seq ranges
    expect(out).toContain("### Summary IDs for Drill-Down");
    for (const id of createdIds) {
      expect(out).toContain(id);
    }
    expect(out).toContain("seq 0-19");
    expect(out).toContain("seq 80-99");
  });

  it("covers mixed frontier (D1 + unconsumed D0s) with zero gaps and zero consumed duplicates", () => {
    const d0a = store.createSummary(conversationId, 0, "Consumed leaf A", [], {
      messageRange: { from: 0, to: 9 },
    });
    const d0b = store.createSummary(conversationId, 0, "Consumed leaf B", [], {
      messageRange: { from: 10, to: 19 },
    });
    const d1 = store.createSummary(
      conversationId,
      1,
      "High-level D1 covering A and B",
      [
        { source_type: "summary", source_id: d0a.id },
        { source_type: "summary", source_id: d0b.id },
      ],
      { messageRange: { from: 0, to: 19 } },
    );
    const d0c = store.createSummary(conversationId, 0, "Unconsumed leaf C", [], {
      messageRange: { from: 20, to: 29 },
    });
    const d0d = store.createSummary(conversationId, 0, "Unconsumed leaf D", [], {
      messageRange: { from: 30, to: 39 },
    });

    const out = assembleSummary(store, conversationId, 4000);
    expect(out).toContain("### High-Level Summary");
    expect(out).toContain("High-level D1 covering A and B");
    expect(out).toContain("### Recent Activity");
    expect(out).toContain("Unconsumed leaf C");
    expect(out).toContain("Unconsumed leaf D");

    // Consumed leaf A/B must NOT appear duplicated in narrative prose
    const narrativePart = out.split("### Summary IDs for Drill-Down")[0]!;
    expect(narrativePart).not.toContain("Consumed leaf A");
    expect(narrativePart).not.toContain("Consumed leaf B");

    // Drill-Down contains D1 + D0c + D0d with ranges
    const drillPart = out.split("### Summary IDs for Drill-Down")[1]!;
    expect(drillPart).toContain(`${d1.id} [D1 | seq 0-19]`);
    expect(drillPart).toContain(`${d0c.id} [D0 | seq 20-29]`);
    expect(drillPart).toContain(`${d0d.id} [D0 | seq 30-39]`);
  });

  it("NEVER truncates Summary IDs for Drill-Down to empty even when narrative texts vastly exceed maxTokens", () => {
    const hugeProse = "Detailed architectural discussion about distributed consensus and Raft logs. ".repeat(400); // ~8500 tokens each
    const s1 = store.createSummary(conversationId, 1, hugeProse, [], {
      messageRange: { from: 0, to: 100 },
    });
    const s2 = store.createSummary(conversationId, 0, hugeProse, [], {
      messageRange: { from: 101, to: 150 },
    });

    // Tight budget (600 tokens) vs ~17000 tokens of summaries
    const out = assembleSummary(store, conversationId, 600);
    expect(out).toContain("### Summary IDs for Drill-Down");
    const drillPart = out.split("### Summary IDs for Drill-Down")[1]!;
    expect(drillPart).toContain(s2.id);
    expect(drillPart).toContain(s1.id);
    expect(drillPart).toContain("seq 101-150");
    expect(drillPart).toContain("seq 0-100");
    // Respects approximate token ceiling
    expect(estimateTokens(out)).toBeLessThanOrEqual(750);
  });

  it("includes Current Task section verbatim when split-turn prompt is provided", () => {
    store.createSummary(conversationId, 0, "Earlier investigation work.", [], {
      messageRange: { from: 0, to: 15 },
    });

    const out = assembleSummary(store, conversationId, 2000, {
      currentTaskPrompt: "Migrate the SQLite driver to node:sqlite and verify all FTS5 triggers.",
    });

    expect(out).toContain("### Current Task");
    expect(out).toContain("Migrate the SQLite driver to node:sqlite");
  });

  it("does not let already-consumed D0/D1 nodes steal narrative budget or bloat Drill-Down", () => {
    // Create 30 consumed D0s -> 5 D1s -> 1 D2 + 2 unconsumed D0s (mirrors a long 1-hour session)
    const d1Ids: string[] = [];
    for (let g = 0; g < 5; g++) {
      const childRefs = [];
      for (let k = 0; k < 6; k++) {
        const idx = g * 6 + k;
        const d0 = store.createSummary(
          conversationId,
          0,
          `Consumed leaf summary #${idx} covering routine step ${idx} in module_${idx}.ts.`,
          [],
          { messageRange: { from: idx * 20, to: idx * 20 + 19 } },
        );
        childRefs.push({ source_type: "summary" as const, source_id: d0.id });
      }
      const d1 = store.createSummary(
        conversationId,
        1,
        `Consumed D1 group ${g} summarizing modules ${g * 6}..${g * 6 + 5}.`,
        childRefs,
        { messageRange: { from: g * 120, to: g * 120 + 119 } },
      );
      d1Ids.push(d1.id);
    }

    const d2Text =
      "High-level D2 narrative covering the entire first five phases. " +
      "Critical architectural details and remaining blockers preserved cleanly. ".repeat(25);
    const d2 = store.createSummary(
      conversationId,
      2,
      d2Text,
      d1Ids.map((id) => ({ source_type: "summary" as const, source_id: id })),
      { messageRange: { from: 0, to: 599 } },
    );
    const leafA = store.createSummary(
      conversationId,
      0,
      "Active unconsumed leaf A with recent implementation details. ".repeat(18),
      [],
      { messageRange: { from: 600, to: 625 } },
    );
    const leafB = store.createSummary(
      conversationId,
      0,
      "Active unconsumed leaf B with final verification steps. ".repeat(18),
      [],
      { messageRange: { from: 626, to: 640 } },
    );

    // Tight budget that fits the 3 active frontier narratives (~1200 tok) + active Drill-Down (~120 tok),
    // but would truncate narrative if Phase 1 reserved 25%+ for 35 consumed nodes.
    const outTight = assembleSummary(store, conversationId, 1600);
    expect(outTight).not.toContain("[truncated; call lcm_expand");
    const drillTight = outTight.split("### Summary IDs for Drill-Down")[1]!;
    expect(drillTight).toContain(d2.id);
    expect(drillTight).toContain(leafA.id);
    expect(drillTight).toContain(leafB.id);

    // Generous budget (8000 tok): Phase 4 must cap extra consumed Drill-Down lines (<= 8 extra),
    // never dumping all 35 consumed D0/D1 nodes into the summary.
    const outWide = assembleSummary(store, conversationId, 8000);
    const drillWideLines = outWide
      .split("### Summary IDs for Drill-Down")[1]!
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("- "));
    // 3 active frontier + at most 8 extra consumed nodes = <= 11 lines (vs 38 previously)
    expect(drillWideLines.length).toBeLessThanOrEqual(11);
    expect(drillWideLines.length).toBeGreaterThanOrEqual(3);
  });
});

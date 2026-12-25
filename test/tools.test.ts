import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DatabaseSync, execPragma } from "../src/db/sqlite.js";
import { runMigrations } from "../src/db/schema.js";
import { LcmStore } from "../src/db/store.js";
import { createLcmGrepTool } from "../src/tools/lcm-grep.js";
import { createLcmDescribeTool } from "../src/tools/lcm-describe.js";
import { createLcmExpandTool } from "../src/tools/lcm-expand.js";
import { sanitizeFtsQuery, extractSnippet, extractSearchableText } from "../src/utils.js";

let db: DatabaseSync;
let store: LcmStore;
let conversationId: string;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  execPragma(db, "foreign_keys = ON");
  runMigrations(db);
  store = new LcmStore(db);
  conversationId = store.getOrCreateConversation("tools-sess", null, "/project").id;
});

afterEach(() => {
  db.close();
});

describe("utility functions", () => {
  it("sanitizes FTS5 queries safely", () => {
    expect(sanitizeFtsQuery("hello world")).toBe('"hello" "world"');
    expect(sanitizeFtsQuery('say "hello"')).toBe('"say" """hello"""');
    expect(sanitizeFtsQuery("error AND fix")).toBe('"error" "AND" "fix"');
    expect(sanitizeFtsQuery("   ")).toBe("");
  });

  it("extracts snippets and searchable text across message roles", () => {
    const snippet = extractSnippet("a".repeat(100) + "ERROR_HERE" + "b".repeat(100), "ERROR_HERE", 40);
    expect(snippet).toContain("ERROR_HERE");
    expect(
      extractSearchableText({
        role: "assistant",
        content: [
          { type: "text", text: "Checking" },
          { type: "toolCall", name: "read", arguments: { path: "foo.ts" } },
          { type: "thinking", thinking: "secret thought" },
        ],
      }),
    ).toBe('Checking\n[tool: read({"path":"foo.ts"})]');
  });
});

describe("lcm_grep tool (FTS5, regex, paginated message_id lookup)", () => {
  it("paginates giant toolResult by message_id without dumping 100 KB into context", async () => {
    const hugeBody = "HEADER\n" + "log line\n".repeat(10000) + "NEEDLE_AT_LINE_10002\nFOOTER";
    const stored = store.appendMessage(conversationId, "e1", {
      role: "toolResult",
      toolCallId: "tc-huge",
      toolName: "bash",
      content: [{ type: "text", text: hugeBody }],
      timestamp: 1000,
    })!;

    const grep = createLcmGrepTool(() => store, () => conversationId);

    // Page 1 capped at 2000 chars
    const page1 = await grep.execute(
      "c1",
      { message_id: stored.id, offset: 0, max_chars: 2000 },
      undefined,
      undefined,
      {} as any,
    );
    expect(page1.isError).toBeUndefined();
    expect(page1.content[0]!.text).toContain("Showing chars 0..2000");
    expect(page1.content[0]!.text).toContain(`offset=2000`);
    expect(page1.content[0]!.text.length).toBeLessThan(2600);

    // Search within specific message_id finds NEEDLE directly
    const within = await grep.execute(
      "c2",
      { message_id: stored.id, query: "NEEDLE_AT_LINE_10002" },
      undefined,
      undefined,
      {} as any,
    );
    expect(within.content[0]!.text).toContain("NEEDLE_AT_LINE_10002");
  });

  it("caps hard max_chars even if caller requests 1_000_000", async () => {
    const stored = store.appendMessage(conversationId, "e1", {
      role: "toolResult",
      toolCallId: "tc-2",
      toolName: "read",
      content: [{ type: "text", text: "Z".repeat(80000) }],
      timestamp: 2000,
    })!;

    const grep = createLcmGrepTool(() => store, () => conversationId);
    const res = await grep.execute(
      "c3",
      { message_id: stored.id, max_chars: 1_000_000 },
      undefined,
      undefined,
      {} as any,
    );
    expect(res.content[0]!.text.length).toBeLessThan(34000);
  });
});

describe("lcm_describe & lcm_expand tools", () => {
  it("describes active frontier with seq ranges and expands D1 -> D0 -> original messages", async () => {
    const m1 = store.appendMessage(conversationId, "e1", { role: "user", content: "Original bug: ECONNREFUSED 5432", timestamp: 1 })!;
    const m2 = store.appendMessage(conversationId, "e2", { role: "assistant", content: [{ type: "text", text: "Fixed postgres port" }], timestamp: 2 })!;

    const d0 = store.recordLeafSummaryAndMarkCompacted(conversationId, "Resolved Postgres ECONNREFUSED.", [m1, m2]);
    const d1 = store.createSummary(
      conversationId,
      1,
      "Database connectivity milestone",
      [{ source_type: "summary", source_id: d0.id }],
      { messageRange: { from: 0, to: 1 } },
    );

    const describeTool = createLcmDescribeTool(() => store, () => conversationId);
    const overview = await describeTool.execute("d1", { section: "overview" }, undefined, undefined, {} as any);
    expect(overview.content[0]!.text).toContain(d1.id);
    expect(overview.content[0]!.text).toContain("seq 0-1");

    const byId = await describeTool.execute("d2", { section: "by_id", summary_id: d0.id }, undefined, undefined, {} as any);
    expect(byId.content[0]!.text).toContain(d1.id); // lineage

    const expandTool = createLcmExpandTool(() => store, () => conversationId);
    const expanded = await expandTool.execute(
      "x1",
      { summary_id: d1.id, depth: 2, max_tokens: 4000 },
      undefined,
      undefined,
      {} as any,
    );
    expect(expanded.content[0]!.text).toContain("Original bug: ECONNREFUSED 5432");
    expect(expanded.content[0]!.text).toContain(`msg_id=${m1.id}`);
  });
});

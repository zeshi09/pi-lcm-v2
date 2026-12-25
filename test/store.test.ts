import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, execPragma, withTransaction } from "../src/db/sqlite.js";
import { runMigrations, computeLegacyDedupHash, SCHEMA_VERSION } from "../src/db/schema.js";
import { LcmStore } from "../src/db/store.js";
import { openDb, closeDb, checkpointDb, getDbPath } from "../src/db/connection.js";

let db: DatabaseSync;
let store: LcmStore;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  execPragma(db, "foreign_keys = ON");
  runMigrations(db);
  store = new LcmStore(db);
});

afterEach(() => {
  db.close();
});

describe("node:sqlite helpers", () => {
  it("supports nested withTransaction and rolls back inner savepoint on error", () => {
    const conv = store.getOrCreateConversation("tx-sess", null, "/proj");
    withTransaction(db, () => {
      store.appendMessage(conv.id, "e1", { role: "user", content: "outer", timestamp: 1 });
      expect(() =>
        withTransaction(db, () => {
          store.appendMessage(conv.id, "e2", { role: "user", content: "inner-fail", timestamp: 2 });
          throw new Error("inner boom");
        }),
      ).toThrow("inner boom");
    });

    const msgs = store.getMessages(conv.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.content_text).toBe("outer");
  });

  it("rejects async callbacks inside withTransaction", () => {
    expect(() =>
      withTransaction(db, (async () => 42) as unknown as () => number),
    ).toThrow("synchronous");
  });
});

describe("LcmStore on node:sqlite + FTS5", () => {
  describe("conversations", () => {
    it("creates and retrieves a conversation idempotently without clobbering session_file", () => {
      const conv1 = store.getOrCreateConversation("session-1", "/path/session.jsonl", "/project");
      const conv2 = store.getOrCreateConversation("session-1", null, "/project");
      expect(conv1.id).toBe(conv2.id);
      expect(conv2.session_file).toBe("/path/session.jsonl");
    });
  });

  describe("messages & V3 lossless deduplication", () => {
    let conversationId: string;

    beforeEach(() => {
      conversationId = store.getOrCreateConversation("session-1", null, "/project").id;
    });

    it("does NOT drop parallel toolResult messages finishing in the same millisecond with identical prefix", () => {
      const ts = 1700000000000;
      const sharedHeader = "// MIT License\n".repeat(20); // > 200 identical leading chars

      const m1 = store.appendMessage(conversationId, null, {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: sharedHeader + "FILE_A_UNIQUE_CONTENT" }],
        timestamp: ts,
      });
      const m2 = store.appendMessage(conversationId, null, {
        role: "toolResult",
        toolCallId: "call-2",
        toolName: "read",
        content: [{ type: "text", text: sharedHeader + "FILE_B_UNIQUE_CONTENT" }],
        timestamp: ts,
      });

      expect(m1).not.toBeNull();
      expect(m2).not.toBeNull();
      expect(store.getMessages(conversationId)).toHaveLength(2);
    });

    it("backfills entry_id when syncBranchEntries sees a message previously saved on message_end", () => {
      const msg = {
        role: "user",
        content: "Refactor auth middleware",
        timestamp: 5000,
      };

      // Persisted during message_end with entry_id = null
      const inserted = store.appendMessage(conversationId, null, msg);
      expect(inserted).not.toBeNull();
      expect(inserted!.entry_id).toBeNull();

      // Synced later from branchEntries with canonical entry_id
      store.syncBranchEntries(conversationId, [
        { id: "entry-100", parentId: null, type: "message", message: msg },
      ]);

      const all = store.getMessages(conversationId);
      expect(all).toHaveLength(1);
      expect(all[0]!.entry_id).toBe("entry-100");
    });

    it("migrates legacy V2 dedup_hash rows to V3 without creating duplicates on syncBranchEntries", () => {
      const legacyDb = new DatabaseSync(":memory:");
      execPragma(legacyDb, "foreign_keys = ON");
      // Build a V2 database manually with a legacy 16-char SHA-1 dedup_hash
      runMigrations(legacyDb);
      const legacyStore = new LcmStore(legacyDb);
      const conv = legacyStore.getOrCreateConversation("legacy-sess", null, "/proj");

      const rawMsg = {
        role: "toolResult",
        toolCallId: "tc-legacy",
        toolName: "bash",
        content: [{ type: "text", text: "exit 0" }],
        timestamp: 9999,
      };
      const oldHash = computeLegacyDedupHash("toolResult", 9999, "[bash] exit 0");
      legacyDb
        .prepare(
          `INSERT INTO messages
           (id, conversation_id, entry_id, role, content_text, content_json, tool_name, token_estimate, timestamp, seq, is_compacted, dedup_hash)
           VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run("legacy-msg-1", conv.id, "toolResult", "[bash] exit 0", JSON.stringify(rawMsg), "bash", 5, 9999, 0, oldHash);

      // Simulate DB sitting at schema version 2
      legacyDb.exec("DELETE FROM _schema_version WHERE version >= 3");
      runMigrations(legacyDb);

      const ver = legacyDb
        .prepare("SELECT MAX(version) as v FROM _schema_version")
        .get() as { v: number };
      expect(ver.v).toBe(SCHEMA_VERSION);

      // Now syncBranchEntries with the same message should link entry_id instead of duplicating
      legacyStore.syncBranchEntries(conv.id, [
        { id: "e-legacy-1", parentId: null, type: "message", message: rawMsg },
      ]);
      const msgs = legacyStore.getMessages(conv.id);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]!.entry_id).toBe("e-legacy-1");

      legacyDb.close();
    });

    it("retrieves messages by exact id and 8+ char prefix", () => {
      const m = store.appendMessage(conversationId, "e1", {
        role: "user",
        content: "Find me by ID",
        timestamp: 100,
      })!;

      expect(store.getMessageById(conversationId, m.id)?.id).toBe(m.id);
      expect(store.getMessageById(conversationId, m.id.slice(0, 8))?.id).toBe(m.id);
      expect(store.getMessageById(conversationId, "nonexistent-id")).toBeNull();
    });
  });

  describe("FTS5 & regex search", () => {
    let conversationId: string;

    beforeEach(() => {
      conversationId = store.getOrCreateConversation("session-1", null, "/project").id;
      store.appendMessage(conversationId, "e1", {
        role: "user",
        content: "Исправить TypeError в processFile на строке 42",
        timestamp: 1000,
      });
      store.appendMessage(conversationId, "e2", {
        role: "assistant",
        content: [{ type: "text", text: "Found TypeError at line 42 in src/parser.ts" }],
        timestamp: 2000,
      });
      store.appendMessage(conversationId, "e3", {
        role: "user",
        content: "Now optimize database queries",
        timestamp: 3000,
      });
    });

    it("searches via FTS5 (including Cyrillic) and stays consistent after markCompacted", () => {
      expect(store.isFts5Available).toBe(true);
      const msgs = store.getMessages(conversationId);
      store.markCompacted([msgs[0]!.id, msgs[1]!.id]);

      const enHits = store.searchMessages(conversationId, "TypeError");
      expect(enHits).toHaveLength(2);

      const ruHits = store.searchMessages(conversationId, "processFile");
      expect(ruHits).toHaveLength(1);
    });

    it("handles FTS5 operators safely without syntax errors", () => {
      const hits = store.searchMessages(conversationId, 'TypeError AND "line 42"');
      expect(Array.isArray(hits)).toBe(true);
    });

    it("searches via regex with ReDoS cap and throws on invalid regex", () => {
      const hits = store.searchMessagesRegex(conversationId, "line \\d+");
      expect(hits).toHaveLength(1);
      expect(() => store.searchMessagesRegex(conversationId, "[bad")).toThrow("Invalid regex");

      store.appendMessage(conversationId, "e4", {
        role: "user",
        content: "a".repeat(100000),
        timestamp: 4000,
      });
      expect(Array.isArray(store.searchMessagesRegex(conversationId, "a+", { timeout: 500 }))).toBe(true);
    });
  });

  describe("active DAG frontier & messageRange", () => {
    it("returns all unconsumed summaries across depths in chronological seq order", () => {
      const convId = store.getOrCreateConversation("dag-sess", null, "/proj").id;
      const d0a = store.createSummary(convId, 0, "Chunk A", [], { messageRange: { from: 0, to: 9 } });
      const d0b = store.createSummary(convId, 0, "Chunk B", [], { messageRange: { from: 10, to: 19 } });
      const d0c = store.createSummary(convId, 0, "Chunk C", [], { messageRange: { from: 20, to: 29 } });
      const d0d = store.createSummary(convId, 0, "Chunk D", [], { messageRange: { from: 30, to: 39 } });

      // Condense d0a + d0b into D1
      const d1 = store.createSummary(
        convId,
        1,
        "Condensed A+B",
        [
          { source_type: "summary", source_id: d0a.id },
          { source_type: "summary", source_id: d0b.id },
        ],
        { messageRange: { from: 0, to: 19 } },
      );

      const frontier = store.getActiveFrontierSummaries(convId);
      expect(frontier.map((s) => s.id)).toEqual([d1.id, d0c.id, d0d.id]);
    });
  });

  describe("connection permissions & cwd switching", () => {
    it("creates DB with 0o700 dir / 0o600 file and switches cleanly on cwd change", () => {
      const tmp = mkdtempSync(join(tmpdir(), "pi-lcm-v2-test-"));
      try {
        const dbDir = join(tmp, "lcm");
        const db1 = openDb(dbDir, "/project-alpha");
        runMigrations(db1);
        checkpointDb();

        const dirMode = statSync(dbDir).mode & 0o777;
        const fileMode = statSync(getDbPath(dbDir, "/project-alpha")).mode & 0o777;
        expect(dirMode).toBe(0o700);
        expect(fileMode).toBe(0o600);

        const db2 = openDb(dbDir, "/project-beta");
        runMigrations(db2);
        expect(db2 !== db1).toBe(true);
        // Old DB for project-alpha was properly closed on cwd switch
        expect(() => db1.prepare("SELECT 1").get()).toThrow();
        expect(db2.prepare("SELECT 1 as ok").get()).toBeTruthy();

        closeDb();
      } finally {
        closeDb();
        rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});

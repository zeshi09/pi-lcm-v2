/**
 * Database schema and migrations (V1 -> V2 -> V3) for node:sqlite.
 *
 * V3 improvements over pi-lcm v1:
 * - Full SHA-256 dedup_hash incorporating toolCallId + full content hash (no 200-char collisions)
 * - Partial UNIQUE index on (conversation_id, entry_id) WHERE entry_id IS NOT NULL
 * - FTS5 update trigger scoped strictly to AFTER UPDATE OF content_text (markCompacted never re-indexes FTS)
 */

import { createHash } from "node:crypto";
import { extractDedupExtraKey } from "../utils.js";
import { type DatabaseSync, toPlainRow, toPlainRows, withTransaction } from "./sqlite.js";

export const SCHEMA_VERSION = 3;

export function runMigrations(db: DatabaseSync): void {
  // Check and apply migrations atomically inside BEGIN IMMEDIATE to prevent concurrent migration races
  withTransaction(db, () => {
    const hasVersionTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='_schema_version'")
      .get();

    let currentVersion = 0;
    if (hasVersionTable) {
      const row = toPlainRow<{ version: number }>(
        db.prepare("SELECT version FROM _schema_version ORDER BY version DESC LIMIT 1").get(),
      );
      currentVersion = row?.version ?? 0;
    }

    if (currentVersion >= SCHEMA_VERSION) return;

    if (currentVersion < 1) {
      applyV1(db);
      db.prepare("INSERT INTO _schema_version (version) VALUES (?)").run(1);
    }
    if (currentVersion < 2) {
      applyV2(db);
      db.prepare("INSERT INTO _schema_version (version) VALUES (?)").run(2);
    }
    if (currentVersion < 3) {
      applyV3(db);
      db.prepare("INSERT INTO _schema_version (version) VALUES (?)").run(3);
    }
  });
}

function applyV1(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _schema_version (
      version INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id            TEXT PRIMARY KEY,
      session_id    TEXT NOT NULL UNIQUE,
      session_file  TEXT,
      cwd           TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      entry_id        TEXT,
      role            TEXT NOT NULL,
      content_text    TEXT NOT NULL,
      content_json    TEXT NOT NULL,
      tool_name       TEXT,
      token_estimate  INTEGER NOT NULL,
      timestamp       INTEGER NOT NULL,
      seq             INTEGER NOT NULL,
      is_compacted    INTEGER DEFAULT 0,
      dedup_hash      TEXT NOT NULL,
      UNIQUE(conversation_id, seq),
      UNIQUE(conversation_id, dedup_hash)
    );

    CREATE TABLE IF NOT EXISTS summaries (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      depth           INTEGER NOT NULL,
      text            TEXT NOT NULL,
      token_estimate  INTEGER NOT NULL,
      metadata_json   TEXT,
      created_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS summary_sources (
      summary_id  TEXT NOT NULL REFERENCES summaries(id),
      source_type TEXT NOT NULL,
      source_id   TEXT NOT NULL,
      seq         INTEGER NOT NULL,
      PRIMARY KEY (summary_id, source_type, source_id)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_role ON messages(conversation_id, role);
    CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(conversation_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_summaries_conversation ON summaries(conversation_id, depth);
    CREATE INDEX IF NOT EXISTS idx_summary_sources_source ON summary_sources(source_type, source_id);
  `);

  setupFts5(db);
}

/** V2 migration: backfill dedup_hash for legacy V1 DBs. */
function applyV2(db: DatabaseSync): void {
  const cols = toPlainRows<{ name: string }>(db.prepare("PRAGMA table_info(messages)").all());
  if (cols.some((c) => c.name === "dedup_hash")) return;

  db.exec("ALTER TABLE messages ADD COLUMN dedup_hash TEXT");

  const rows = toPlainRows<{ rowid: number; role: string; timestamp: number; content_text: string; content_json: string }>(
    db.prepare("SELECT rowid, role, timestamp, content_text, content_json FROM messages WHERE dedup_hash IS NULL").all(),
  );
  const update = db.prepare("UPDATE messages SET dedup_hash = ? WHERE rowid = ?");
  for (const row of rows) {
    const extraKey = parseExtraKeyFromJson(row.content_json);
    const hash = computeDedupHash(row.role, row.timestamp, row.content_text, extraKey);
    update.run(hash, row.rowid);
  }

  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedup ON messages(conversation_id, dedup_hash)");
  } catch {
    console.warn("[LCM] Could not create dedup index on legacy V1 data");
  }
}

/**
 * V3 migration:
 * 1. Add partial UNIQUE index on (conversation_id, entry_id) WHERE entry_id IS NOT NULL.
 * 2. Recompute dedup_hash using V3 formula (SHA-256 with toolCallId + full content hash)
 *    so migrating a pi-lcm v1 DB never duplicates messages when branchEntries are synced.
 * 3. Upgrade FTS5 update trigger to AFTER UPDATE OF content_text ON messages.
 */
function applyV3(db: DatabaseSync): void {
  // 1. Upgrade FTS5 update trigger FIRST so the dedup_hash backfill below does NOT trigger FTS5 re-indexing
  if (hasFts5(db)) {
    try {
      db.exec("SAVEPOINT fts_v3_trigger");
      db.exec("DROP TRIGGER IF EXISTS messages_fts_au");
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content_text ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content_text)
            VALUES ('delete', old.rowid, old.content_text);
          INSERT INTO messages_fts(rowid, content_text) VALUES (new.rowid, new.content_text);
        END
      `);
      db.exec("RELEASE fts_v3_trigger");
    } catch {
      try { db.exec("ROLLBACK TO fts_v3_trigger"); } catch {}
      try { db.exec("RELEASE fts_v3_trigger"); } catch {}
    }
  }

  // 2. Partial unique index on (conversation_id, entry_id)
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_entry_id
      ON messages(conversation_id, entry_id)
      WHERE entry_id IS NOT NULL
    `);
  } catch {
    console.warn("[LCM] Could not create unique entry_id index on legacy data");
  }

  // 3. Recompute legacy 16-char SHA-1 dedup_hash rows to V3 32-char SHA-256
  const legacyRows = toPlainRows<{
    rowid: number;
    conversation_id: string;
    role: string;
    timestamp: number;
    content_text: string;
    content_json: string;
    dedup_hash: string;
  }>(
    db.prepare("SELECT rowid, conversation_id, role, timestamp, content_text, content_json, dedup_hash FROM messages WHERE length(dedup_hash) < 32").all(),
  );

  if (legacyRows.length > 0) {
    const updateStmt = db.prepare("UPDATE messages SET dedup_hash = ? WHERE rowid = ?");
    const seen = new Set<string>();
    for (const row of legacyRows) {
      const extraKey = parseExtraKeyFromJson(row.content_json);
      let nextHash = computeDedupHash(row.role, row.timestamp, row.content_text, extraKey);
      const composite = `${row.conversation_id}:${nextHash}`;
      if (seen.has(composite)) {
        nextHash = computeDedupHash(row.role, row.timestamp, row.content_text, `${extraKey}|rowid:${row.rowid}`);
      }
      seen.add(`${row.conversation_id}:${nextHash}`);
      try {
        updateStmt.run(nextHash, row.rowid);
      } catch {
        // Ignore if conflicting with already-migrated row
      }
    }
  }
}

function parseExtraKeyFromJson(contentJson: string): string {
  try {
    return extractDedupExtraKey(JSON.parse(contentJson));
  } catch {
    return "";
  }
}

function setupFts5(db: DatabaseSync): void {
  try {
    db.exec("SAVEPOINT fts_setup");

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content_text,
        content='messages',
        content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content_text) VALUES (new.rowid, new.content_text);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content_text)
          VALUES ('delete', old.rowid, old.content_text);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF content_text ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content_text)
          VALUES ('delete', old.rowid, old.content_text);
        INSERT INTO messages_fts(rowid, content_text) VALUES (new.rowid, new.content_text);
      END;
    `);

    db.exec("RELEASE fts_setup");
  } catch {
    try { db.exec("ROLLBACK TO fts_setup"); } catch {}
    try { db.exec("RELEASE fts_setup"); } catch {}
    console.warn("[LCM] FTS5 not available, falling back to LIKE-based search");
  }
}

/**
 * V3 dedup hash: 32 hex chars of SHA-256(role | extraKey | timestamp | SHA-256(full content)).
 * Prevents silent loss of parallel toolResult messages finishing in the same millisecond.
 */
export function computeDedupHash(
  role: string,
  timestamp: number,
  contentText: string,
  extraKey: string = "",
): string {
  const contentHash = createHash("sha256").update(contentText).digest("hex");
  return createHash("sha256")
    .update(`${role}|${extraKey}|${timestamp}|${contentHash}`)
    .digest("hex")
    .slice(0, 32);
}

/** Legacy V1/V2 hash kept only for migration/tests. */
export function computeLegacyDedupHash(role: string, timestamp: number, contentText: string): string {
  return createHash("sha1")
    .update(`${role}|${timestamp}|${contentText.slice(0, 200)}`)
    .digest("hex")
    .slice(0, 16);
}

export function hasFts5(db: DatabaseSync): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages_fts'")
      .get();
    return !!row;
  } catch {
    return false;
  }
}

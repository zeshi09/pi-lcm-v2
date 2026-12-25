/**
 * SQLite connection management using built-in node:sqlite (DatabaseSync),
 * WAL mode, busy timeout, secure permissions, and cwd tracking.
 */

import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { hashCwd } from "../utils.js";
import { assertNodeSqliteRuntime, DatabaseSync, execPragma, toPlainRow } from "./sqlite.js";

let db: DatabaseSync | null = null;
let currentCwd: string | null = null;
let currentDbDir: string | null = null;

export function getDbPath(dbDir: string, cwd: string): string {
  return join(dbDir, `${hashCwd(cwd)}.db`);
}

export function openDb(dbDir: string, cwd: string): DatabaseSync {
  assertNodeSqliteRuntime();

  if (db && (currentCwd !== cwd || currentDbDir !== dbDir)) {
    closeDb();
  }
  if (db) return db;

  mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const dbPath = getDbPath(dbDir, cwd);

  db = new DatabaseSync(dbPath);

  try {
    chmodSync(dbPath, 0o600);
  } catch {
    // May fail on some filesystems
  }

  // Set busy_timeout BEFORE journal_mode = WAL, and retry WAL activation on SQLITE_BUSY/LOCKED
  // (concurrent first-time DB creation can transiently race before WAL headers are initialized).
  execPragma(db, "busy_timeout = 5000");
  enableWalWithRetry(db);
  execPragma(db, "foreign_keys = ON");
  execPragma(db, "synchronous = NORMAL");

  ensureMetadata(db, cwd);
  currentCwd = cwd;
  currentDbDir = dbDir;

  return db;
}

export function closeDb(): void {
  if (!db) return;
  try {
    execPragma(db, "wal_checkpoint(PASSIVE)");
  } catch {
    // Non-fatal
  }
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
  db = null;
  currentCwd = null;
  currentDbDir = null;
}

/** TRUNCATE checkpoint after compaction (safe — called under mutex). */
export function checkpointDb(): void {
  if (!db) return;
  try {
    execPragma(db, "wal_checkpoint(TRUNCATE)");
  } catch {
    // Non-fatal
  }
}

function enableWalWithRetry(database: DatabaseSync, maxAttempts: number = 25): void {
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      execPragma(database, "journal_mode = WAL");
      return;
    } catch (e: any) {
      const msg = String(e?.message ?? e ?? "").toLowerCase();
      const isLockErr = msg.includes("locked") || msg.includes("busy");
      if (!isLockErr || attempt === maxAttempts - 1) {
        throw e;
      }
      Atomics.wait(sleepBuf, 0, 0, Math.min(100, 10 + attempt * 10));
    }
  }
}

function ensureMetadata(database: DatabaseSync, cwd: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS _metadata (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  const row = toPlainRow<{ value: string }>(
    database.prepare("SELECT value FROM _metadata WHERE key = 'cwd'").get(),
  );

  if (!row) {
    database.prepare("INSERT OR IGNORE INTO _metadata (key, value) VALUES ('cwd', ?)").run(cwd);
  } else if (row.value !== cwd) {
    console.warn(
      `[LCM] DB cwd mismatch: stored="${row.value}" current="${cwd}". ` +
        `This may indicate a hash collision or moved project.`,
    );
  }
}

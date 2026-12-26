/**
 * SQLite connection management using built-in node:sqlite (DatabaseSync),
 * WAL mode, busy timeout, secure permissions, and cwd tracking.
 */

import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { hashCwd } from "../utils.js";
import { assertNodeSqliteRuntime, DatabaseSync, execPragma, toPlainRow } from "./sqlite.js";

export function getDbPath(dbDir: string, cwd: string): string {
  return join(dbDir, `${hashCwd(cwd)}.db`);
}

/**
 * Per-instance SQLite connection manager so multiple extension instances
 * running concurrently in the same Node.js process never clobber or close
 * each other's DatabaseSync handles.
 */
export class DbConnectionManager {
  private db: DatabaseSync | null = null;
  private currentCwd: string | null = null;
  private currentDbDir: string | null = null;

  get current(): DatabaseSync | null {
    return this.db;
  }

  open(dbDir: string, cwd: string): DatabaseSync {
    assertNodeSqliteRuntime();

    if (this.db && (this.currentCwd !== cwd || this.currentDbDir !== dbDir)) {
      this.close();
    }
    if (this.db) return this.db;

    mkdirSync(dbDir, { recursive: true, mode: 0o700 });
    const dbPath = getDbPath(dbDir, cwd);

    const handle = new DatabaseSync(dbPath);

    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // May fail on some filesystems
    }

    // Set busy_timeout BEFORE journal_mode = WAL, and retry WAL activation on SQLITE_BUSY/LOCKED
    // (concurrent first-time DB creation can transiently race before WAL headers are initialized).
    execPragma(handle, "busy_timeout = 5000");
    enableWalWithRetry(handle);
    execPragma(handle, "foreign_keys = ON");
    execPragma(handle, "synchronous = NORMAL");

    ensureMetadata(handle, cwd);
    this.db = handle;
    this.currentCwd = cwd;
    this.currentDbDir = dbDir;

    return handle;
  }

  close(): void {
    if (!this.db) return;
    closeDbHandle(this.db);
    this.db = null;
    this.currentCwd = null;
    this.currentDbDir = null;
  }

  checkpoint(): void {
    if (!this.db) return;
    checkpointDbHandle(this.db);
  }
}

function closeDbHandle(handle: DatabaseSync): void {
  try {
    execPragma(handle, "wal_checkpoint(PASSIVE)");
  } catch {
    // Non-fatal
  }
  try {
    handle.close();
  } catch {
    // Ignore close errors
  }
}

function checkpointDbHandle(handle: DatabaseSync): void {
  try {
    execPragma(handle, "wal_checkpoint(TRUNCATE)");
  } catch {
    // Non-fatal
  }
}

const defaultManager = new DbConnectionManager();

export function openDb(dbDir: string, cwd: string): DatabaseSync {
  return defaultManager.open(dbDir, cwd);
}

export function closeDb(target?: DatabaseSync | null): void {
  if (target !== undefined) {
    if (target) closeDbHandle(target);
    return;
  }
  defaultManager.close();
}

/** TRUNCATE checkpoint after compaction (safe — called under mutex). */
export function checkpointDb(target?: DatabaseSync | null): void {
  if (target !== undefined) {
    if (target) checkpointDbHandle(target);
    return;
  }
  defaultManager.checkpoint();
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

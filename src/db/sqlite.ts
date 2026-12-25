/**
 * Thin compatibility helpers over Node.js built-in `node:sqlite` (DatabaseSync).
 *
 * Key differences from better-sqlite3 handled here:
 * - No built-in `.pragma()` or `.transaction()` methods -> execPragma / withTransaction
 * - `undefined` and `boolean` are not valid SQLite bind values -> normalizeParam
 * - Rows have `null` prototype -> toPlainRow / toPlainRows
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export { DatabaseSync };

const txDepth = new WeakMap<DatabaseSync, number>();

export function assertNodeSqliteRuntime(): void {
  if (typeof (process.versions as Record<string, string | undefined>).bun === "string") {
    throw new Error(
      "pi-lcm-v2 requires Node.js >=22.19.0 (built-in node:sqlite). Running under Bun is not supported.",
    );
  }
}

export function execPragma(db: DatabaseSync, pragma: string): void {
  db.exec(`PRAGMA ${pragma};`);
}

export function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  return String(value);
}

export function normalizeParams(values: unknown[]): SQLInputValue[] {
  return values.map(normalizeParam);
}

export function toPlainRow<T>(row: unknown): T | undefined {
  if (row === undefined || row === null) return undefined;
  return { ...(row as Record<string, unknown>) } as T;
}

export function toPlainRows<T>(rows: unknown[]): T[] {
  return rows.map((row) => ({ ...(row as Record<string, unknown>) }) as T);
}

/**
 * Synchronous, reentrant-safe transaction helper using BEGIN IMMEDIATE at depth 0
 * and SAVEPOINT for nested calls. Rejects async callbacks immediately so depth
 * tracking can never corrupt across event-loop ticks.
 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  const spName = `lcm_sp_${depth}`;

  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
  } else {
    db.exec(`SAVEPOINT ${spName}`);
  }
  txDepth.set(db, depth + 1);

  let committed = false;
  try {
    const result = fn();
    if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as any).then === "function") {
      throw new Error("withTransaction callback must be synchronous (Promise returned)");
    }

    if (depth === 0) {
      db.exec("COMMIT");
    } else {
      db.exec(`RELEASE ${spName}`);
    }
    committed = true;
    return result;
  } catch (err) {
    if (!committed) {
      try {
        if (depth === 0) {
          db.exec("ROLLBACK");
        } else {
          db.exec(`ROLLBACK TO ${spName}`);
          db.exec(`RELEASE ${spName}`);
        }
      } catch {
        // Best-effort rollback
      }
    }
    throw err;
  } finally {
    if (depth === 0) {
      txDepth.delete(db);
    } else {
      txDepth.set(db, depth);
    }
  }
}

/**
 * Data access layer on built-in `node:sqlite`:
 * CRUD for conversations, messages, and hierarchical DAG summaries.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  uuid,
  estimateTokens,
  extractSearchableText,
  extractDedupExtraKey,
  createSafeRegex,
  RegexTimeoutError,
  sanitizeFtsQuery,
  sessionEntryToStorableMessage,
  applyContextEditToMessage,
} from "../utils.js";
import { hasFts5, computeDedupHash } from "./schema.js";
import {
  type DatabaseSync,
  normalizeParams,
  toPlainRow,
  toPlainRows,
  withTransaction,
} from "./sqlite.js";

// ── Types ─────────────────────────────────────────────────────────

export interface Conversation {
  id: string;
  session_id: string;
  session_file: string | null;
  cwd: string;
  created_at: string;
  updated_at: string;
}

export interface StoredMessage {
  id: string;
  conversation_id: string;
  entry_id: string | null;
  role: string;
  content_text: string;
  content_json: string;
  tool_name: string | null;
  token_estimate: number;
  timestamp: number;
  seq: number;
  is_compacted: number;
}

export interface Summary {
  id: string;
  conversation_id: string;
  depth: number;
  text: string;
  token_estimate: number;
  metadata_json: string | null;
  created_at: string;
}

export interface MessageRange {
  from: number;
  to: number;
}

export interface SourceRef {
  source_type: "message" | "summary";
  source_id: string;
}

export interface SearchResult {
  id: string;
  role: string;
  content_text: string;
  timestamp: number;
  seq: number;
  snippet?: string;
  summary_id?: string;
  summary_depth?: number;
}

export interface LcmStats {
  messages: number;
  summaries: number;
  maxDepth: number;
  dbSizeBytes: number;
}

// ── Store ─────────────────────────────────────────────────────────

export class LcmStore {
  private db: DatabaseSync;
  private fts5Available: boolean;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.fts5Available = hasFts5(db);
  }

  get isFts5Available(): boolean {
    return this.fts5Available;
  }

  // ── Conversations ───────────────────────────────────────────────

  getOrCreateConversation(sessionId: string, sessionFile: string | null, cwd: string): Conversation {
    return withTransaction(this.db, () => {
      const existing = toPlainRow<Conversation>(
        this.db.prepare("SELECT * FROM conversations WHERE session_id = ?").get(sessionId),
      );

      if (existing) {
        const now = new Date().toISOString();
        this.db
          .prepare("UPDATE conversations SET updated_at = ?, session_file = COALESCE(?, session_file) WHERE id = ?")
          .run(...normalizeParams([now, sessionFile ?? null, existing.id]));
        return {
          ...existing,
          updated_at: now,
          session_file: sessionFile ?? existing.session_file,
        };
      }

      const id = uuid();
      const now = new Date().toISOString();
      this.db
        .prepare("INSERT INTO conversations (id, session_id, session_file, cwd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(...normalizeParams([id, sessionId, sessionFile ?? null, cwd, now, now]));

      return {
        id,
        session_id: sessionId,
        session_file: sessionFile ?? null,
        cwd,
        created_at: now,
        updated_at: now,
      };
    });
  }

  getConversation(id: string): Conversation | null {
    return (
      toPlainRow<Conversation>(
        this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id),
      ) ?? null
    );
  }

  private touchConversation(conversationId: string): void {
    this.db
      .prepare("UPDATE conversations SET updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), conversationId);
  }

  // ── Messages ────────────────────────────────────────────────────

  /**
   * Append a message with atomic seq and V3 lossless dedup.
   * - If `entryId` already exists in this conversation, reconciles content if modified by later hooks.
   * - If `entryId` is provided and an unlinked row with the same `dedup_hash` exists (from message_end),
   *   backfills `entry_id` without creating a duplicate.
   */
  appendMessage(conversationId: string, entryId: string | null, message: any): StoredMessage | null {
    if (!message || !message.role) return null;
    if (message.role === "system" || message.role === "compactionSummary") return null;

    const normalizedEntryId = entryId ?? null;
    const contentText = extractSearchableText(message);
    const contentJson = JSON.stringify(message);
    const toolName = message.role === "toolResult" ? (message.toolName ?? null) : null;
    const tokenEst = Math.max(1, estimateTokens(contentText));
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
    const extraKey = extractDedupExtraKey(message);
    const dedupHash = computeDedupHash(message.role, timestamp, contentText, extraKey);

    let effectiveDedupHash = dedupHash;

    return withTransaction(this.db, () => {
      // 1. Primary dedup by entry_id when known
      if (normalizedEntryId !== null) {
        const byEntry = toPlainRow<StoredMessage>(
          this.db
            .prepare("SELECT * FROM messages WHERE conversation_id = ? AND entry_id = ?")
            .get(conversationId, normalizedEntryId),
        );
        if (byEntry) {
          if (byEntry.content_text !== contentText) {
            const updateHash = computeDedupHash(
              message.role,
              timestamp,
              contentText,
              `${extraKey}|entry:${normalizedEntryId}`,
            );
            this.db
              .prepare("UPDATE messages SET content_text = ?, content_json = ?, token_estimate = ?, dedup_hash = ? WHERE id = ?")
              .run(...normalizeParams([contentText, contentJson, tokenEst, updateHash, byEntry.id]));
            this.touchConversation(conversationId);
          }
          return null; // Already persisted
        }

        // Backfill entry_id on row previously stored during message_end (where entry_id was null)
        const byHash = toPlainRow<StoredMessage>(
          this.db
            .prepare("SELECT * FROM messages WHERE conversation_id = ? AND dedup_hash = ?")
            .get(conversationId, dedupHash),
        );
        if (byHash) {
          if (byHash.entry_id === null) {
            this.db
              .prepare("UPDATE messages SET entry_id = ? WHERE id = ?")
              .run(normalizedEntryId, byHash.id);
            this.touchConversation(conversationId);
            return null; // Deduped and linked
          }
          // Another distinct SessionEntry already owns this hash (e.g. two identical messages or
          // two context_edit redactions in the same millisecond) — disambiguate by entry_id.
          effectiveDedupHash = computeDedupHash(
            message.role,
            timestamp,
            contentText,
            `${extraKey}|entry:${normalizedEntryId}`,
          );
        } else {
          // Reconcile unlinked message_end row whose content was later mutated/redacted
          // before being persisted to the session branch (same role + timestamp + tool_name).
          const unlinkedCandidate = toPlainRow<StoredMessage>(
            this.db
              .prepare(
                `SELECT * FROM messages
                 WHERE conversation_id = ? AND entry_id IS NULL AND role = ? AND timestamp = ?
                   AND (tool_name IS ? OR (tool_name IS NULL AND ? IS NULL))
                 ORDER BY seq DESC LIMIT 1`,
              )
              .get(...normalizeParams([conversationId, message.role, timestamp, toolName, toolName])),
          );
          if (unlinkedCandidate) {
            const updateHash = computeDedupHash(
              message.role,
              timestamp,
              contentText,
              `${extraKey}|entry:${normalizedEntryId}`,
            );
            this.db
              .prepare(
                `UPDATE messages
                 SET entry_id = ?, content_text = ?, content_json = ?, token_estimate = ?, dedup_hash = ?
                 WHERE id = ?`,
              )
              .run(
                ...normalizeParams([
                  normalizedEntryId,
                  contentText,
                  contentJson,
                  tokenEst,
                  updateHash,
                  unlinkedCandidate.id,
                ]),
              );
            this.touchConversation(conversationId);
            return null;
          }
        }
      }

      const id = uuid();
      const result = this.db
        .prepare(
          `INSERT INTO messages
           (id, conversation_id, entry_id, role, content_text, content_json, tool_name, token_estimate, timestamp, seq, dedup_hash)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
             COALESCE((SELECT MAX(seq) + 1 FROM messages WHERE conversation_id = ?), 0),
             ?
           WHERE TRUE
           ON CONFLICT(conversation_id, dedup_hash) DO NOTHING`,
        )
        .run(
          ...normalizeParams([
            id,
            conversationId,
            normalizedEntryId,
            message.role,
            contentText,
            contentJson,
            toolName,
            tokenEst,
            timestamp,
            conversationId,
            effectiveDedupHash,
          ]),
        );

      if (Number(result.changes) === 0) return null;

      this.touchConversation(conversationId);

      const row = toPlainRow<{ seq: number }>(
        this.db.prepare("SELECT seq FROM messages WHERE id = ?").get(id),
      );
      const seq = row?.seq ?? 0;

      return {
        id,
        conversation_id: conversationId,
        entry_id: normalizedEntryId,
        role: message.role,
        content_text: contentText,
        content_json: contentJson,
        tool_name: toolName,
        token_estimate: tokenEst,
        timestamp,
        seq,
        is_compacted: 0,
      };
    });
  }

  /**
   * Synchronize all context-producing entries (`message`, `custom_message`, `branch_summary`)
   * and `context_edit` replacements/omissions on the active session branch into the store.
   * Pre-resolves `context_edit` targets present in the same batch so redacted content never
   * touches disk even transiently, and updates earlier stored rows for incremental `context_edit` slices.
   */
  syncBranchEntries(conversationId: string, branchEntries: SessionEntry[]): void {
    if (!branchEntries || branchEntries.length === 0) return;

    const editsByTarget = new Map<string, { content: unknown } | null>();
    const storableIdsInBatch = new Set<string>();

    for (const entry of branchEntries) {
      if (entry?.type === "context_edit" && typeof entry.targetId === "string" && entry.targetId) {
        editsByTarget.set(entry.targetId, entry.replacement ?? null);
      } else if (entry?.id && sessionEntryToStorableMessage(entry) !== null) {
        storableIdsInBatch.add(entry.id);
      }
    }

    withTransaction(this.db, () => {
      for (const entry of branchEntries) {
        const msg = sessionEntryToStorableMessage(entry);
        if (!msg || !entry.id) continue;

        if (editsByTarget.has(entry.id)) {
          const edit = editsByTarget.get(entry.id);
          if (edit === null) {
            this.omitStoredEntry(conversationId, entry.id);
            continue;
          }
          if (edit !== undefined) {
            this.appendMessage(conversationId, entry.id, applyContextEditToMessage(msg, edit));
            continue;
          }
        }

        this.appendMessage(conversationId, entry.id, msg);
      }

      // Apply incremental context_edit entries targeting rows synced on earlier turns
      for (const [targetId, edit] of editsByTarget) {
        if (storableIdsInBatch.has(targetId)) continue;
        this.applyContextEditToStoredEntry(conversationId, targetId, edit);
      }
    });
  }

  private omitStoredEntry(conversationId: string, entryId: string): void {
    const existing = toPlainRow<StoredMessage>(
      this.db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND entry_id = ?")
        .get(conversationId, entryId),
    );
    if (!existing) return;

    const linked = this.db
      .prepare("SELECT 1 FROM summary_sources WHERE source_type = 'message' AND source_id = ? LIMIT 1")
      .get(existing.id);

    if (!linked) {
      this.db.prepare("DELETE FROM messages WHERE id = ?").run(existing.id);
    } else {
      const scrubbed = { role: existing.role, content: "", timestamp: existing.timestamp };
      const dedupHash = computeDedupHash(existing.role, existing.timestamp, "", `omitted:${existing.id}`);
      this.db
        .prepare(
          "UPDATE messages SET content_text = '', content_json = ?, token_estimate = 1, dedup_hash = ? WHERE id = ?",
        )
        .run(...normalizeParams([JSON.stringify(scrubbed), dedupHash, existing.id]));
    }
    this.touchConversation(conversationId);
  }

  private applyContextEditToStoredEntry(
    conversationId: string,
    targetId: string,
    replacement: { content: unknown } | null,
  ): void {
    if (replacement === null) {
      this.omitStoredEntry(conversationId, targetId);
      return;
    }

    const existing = toPlainRow<StoredMessage>(
      this.db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND entry_id = ?")
        .get(conversationId, targetId),
    );
    if (!existing) return;

    let parsed: any;
    try {
      parsed = JSON.parse(existing.content_json);
    } catch {
      parsed = { role: existing.role, content: existing.content_text, timestamp: existing.timestamp };
    }

    const edited = applyContextEditToMessage(parsed, replacement);
    const contentText = extractSearchableText(edited);
    const contentJson = JSON.stringify(edited);
    const tokenEst = Math.max(1, estimateTokens(contentText));
    const extraKey = extractDedupExtraKey(edited);
    const dedupHash = computeDedupHash(
      existing.role,
      existing.timestamp,
      contentText,
      `${extraKey}|entry:${existing.entry_id ?? existing.id}`,
    );

    if (existing.content_text !== contentText || existing.content_json !== contentJson) {
      this.db
        .prepare(
          "UPDATE messages SET content_text = ?, content_json = ?, token_estimate = ?, dedup_hash = ? WHERE id = ?",
        )
        .run(...normalizeParams([contentText, contentJson, tokenEst, dedupHash, existing.id]));
      this.touchConversation(conversationId);
    }
  }

  /**
   * Import an existing non-LCM Pi compaction summary as a D0 DAG node (idempotently keyed by
   * `sourceCompactionEntryId`) so installing LCM or recovering from a fallback never loses
   * prior Pi summary history.
   */
  importExternalCompactionSummary(
    conversationId: string,
    compactionEntryId: string,
    summaryText: string,
    coveredRange?: MessageRange | null,
  ): Summary | null {
    const trimmed = summaryText?.trim();
    if (!trimmed || !compactionEntryId) return null;

    const existing = toPlainRows<Summary>(
      this.db
        .prepare("SELECT * FROM summaries WHERE conversation_id = ? AND metadata_json LIKE ?")
        .all(conversationId, `%"sourceCompactionEntryId":"${compactionEntryId}"%`),
    );
    if (existing.length > 0) return existing[0]!;

    return this.createSummary(conversationId, 0, trimmed, [], {
      sourceCompactionEntryId: compactionEntryId,
      importedFromPiCompaction: true,
      ...(coveredRange ? { messageRange: coveredRange } : { messageRange: { from: -1, to: -1 } }),
    });
  }

  getMessages(conversationId: string, opts?: { from?: number; to?: number; role?: string }): StoredMessage[] {
    let sql = "SELECT * FROM messages WHERE conversation_id = ?";
    const params: unknown[] = [conversationId];

    if (opts?.from !== undefined) {
      sql += " AND seq >= ?";
      params.push(opts.from);
    }
    if (opts?.to !== undefined) {
      sql += " AND seq < ?";
      params.push(opts.to);
    }
    if (opts?.role) {
      sql += " AND role = ?";
      params.push(opts.role);
    }

    sql += " ORDER BY seq ASC";
    return toPlainRows<StoredMessage>(this.db.prepare(sql).all(...normalizeParams(params)));
  }

  getMessageById(conversationId: string, messageId: string): StoredMessage | null {
    if (!messageId?.trim()) return null;
    const trimmed = messageId.trim();

    const exact = toPlainRow<StoredMessage>(
      this.db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND id = ?")
        .get(conversationId, trimmed),
    );
    if (exact) return exact;

    // Allow short UUID prefix lookup (>= 8 chars)
    if (trimmed.length >= 8 && /^[0-9a-f-]+$/i.test(trimmed)) {
      const prefix = toPlainRow<StoredMessage>(
        this.db
          .prepare("SELECT * FROM messages WHERE conversation_id = ? AND id LIKE ? ORDER BY seq DESC LIMIT 1")
          .get(conversationId, `${trimmed}%`),
      );
      if (prefix) return prefix;
    }

    return null;
  }

  getMessagesByIds(ids: string[]): StoredMessage[] {
    if (ids.length === 0) return [];
    const results: StoredMessage[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = toPlainRows<StoredMessage>(
        this.db
          .prepare(`SELECT * FROM messages WHERE id IN (${placeholders}) ORDER BY seq ASC`)
          .all(...normalizeParams(chunk)),
      );
      results.push(...rows);
    }
    return results.sort((a, b) => a.seq - b.seq);
  }

  getUncompactedMessages(conversationId: string, maxSeqExclusive?: number): StoredMessage[] {
    if (maxSeqExclusive !== undefined) {
      return toPlainRows<StoredMessage>(
        this.db
          .prepare("SELECT * FROM messages WHERE conversation_id = ? AND is_compacted = 0 AND seq < ? ORDER BY seq ASC")
          .all(conversationId, maxSeqExclusive),
      );
    }
    return toPlainRows<StoredMessage>(
      this.db
        .prepare("SELECT * FROM messages WHERE conversation_id = ? AND is_compacted = 0 ORDER BY seq ASC")
        .all(conversationId),
    );
  }

  /**
   * Retrieve uncompacted messages belonging strictly to the provided branch entry IDs
   * (preserves active branch isolation and excludes kept tail entries).
   */
  /**
   * Compute the `[min(seq), max(seq)]` range for a set of branch entry IDs in this conversation.
   */
  getSeqRangeForEntryIds(conversationId: string, entryIds: string[]): MessageRange | null {
    if (entryIds.length === 0) return null;
    let minSeq = Infinity;
    let maxSeq = -Infinity;
    for (let i = 0; i < entryIds.length; i += 500) {
      const chunk = entryIds.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const row = toPlainRow<{ min_seq: number | null; max_seq: number | null }>(
        this.db
          .prepare(
            `SELECT MIN(seq) as min_seq, MAX(seq) as max_seq FROM messages
             WHERE conversation_id = ? AND entry_id IN (${placeholders})`,
          )
          .get(...normalizeParams([conversationId, ...chunk])),
      );
      if (row?.min_seq != null && row.min_seq < minSeq) minSeq = row.min_seq;
      if (row?.max_seq != null && row.max_seq > maxSeq) maxSeq = row.max_seq;
    }
    if (!Number.isFinite(minSeq) || !Number.isFinite(maxSeq)) return null;
    return { from: minSeq, to: maxSeq };
  }

  /**
   * Retrieve messages belonging to `entryIds` that are NOT covered by any valid D0 summary
   * lying wholly on `activeBranchEntryIds`.
   *
   * This solves /tree branch divergence where a previously compacted D0 chunk spanned both
   * the shared trunk and an abandoned branch: those trunk messages have `is_compacted = 1`
   * in SQLite, but their mixed D0 summary is excluded from the active branch, so they must
   * be re-compacted cleanly for the active branch without mutating the abandoned branch's DAG.
   */
  getUncoveredMessagesByEntryIds(
    conversationId: string,
    entryIds: string[],
    activeBranchEntryIds: Set<string>,
  ): StoredMessage[] {
    if (entryIds.length === 0) return [];

    // 1. Collect all messages for target entryIds (regardless of is_compacted)
    const allTargetMsgs: StoredMessage[] = [];
    for (let i = 0; i < entryIds.length; i += 500) {
      const chunk = entryIds.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = toPlainRows<StoredMessage>(
        this.db
          .prepare(
            `SELECT * FROM messages
             WHERE conversation_id = ? AND entry_id IN (${placeholders})
             ORDER BY seq ASC`,
          )
          .all(...normalizeParams([conversationId, ...chunk])),
      );
      allTargetMsgs.push(...rows);
    }

    if (allTargetMsgs.length === 0) return [];

    // 2. Determine which compacted messages are already covered by a valid D0 summary on this branch
    const compactedIds = allTargetMsgs.filter((m) => m.is_compacted === 1).map((m) => m.id);
    const coveredByActiveBranch = new Set<string>();

    if (compactedIds.length > 0) {
      const summaryCache = new Map<string, boolean>();
      for (let i = 0; i < compactedIds.length; i += 500) {
        const chunk = compactedIds.slice(i, i + 500);
        const placeholders = chunk.map(() => "?").join(",");
        const links = toPlainRows<{ source_id: string; summary_id: string }>(
          this.db
            .prepare(
              `SELECT ss.source_id, ss.summary_id
               FROM summary_sources ss
               JOIN summaries s ON s.id = ss.summary_id
               WHERE s.conversation_id = ? AND s.depth = 0
                 AND ss.source_type = 'message'
                 AND ss.source_id IN (${placeholders})`,
            )
            .all(...normalizeParams([conversationId, ...chunk])),
        );
        for (const link of links) {
          if (coveredByActiveBranch.has(link.source_id)) continue;
          let onBranch = summaryCache.get(link.summary_id);
          if (onBranch === undefined) {
            const sum = this.getSummary(link.summary_id, conversationId);
            onBranch = sum ? this.isSummaryOnActiveBranch(sum, activeBranchEntryIds) : false;
            summaryCache.set(link.summary_id, onBranch);
          }
          if (onBranch) {
            coveredByActiveBranch.add(link.source_id);
          }
        }
      }
    }

    return allTargetMsgs
      .filter((m) => m.is_compacted === 0 || !coveredByActiveBranch.has(m.id))
      .sort((a, b) => a.seq - b.seq);
  }

  getUncompactedMessagesByEntryIds(conversationId: string, entryIds: string[]): StoredMessage[] {
    if (entryIds.length === 0) return [];
    const results: StoredMessage[] = [];
    for (let i = 0; i < entryIds.length; i += 500) {
      const chunk = entryIds.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = toPlainRows<StoredMessage>(
        this.db
          .prepare(
            `SELECT * FROM messages
             WHERE conversation_id = ? AND is_compacted = 0 AND entry_id IN (${placeholders})
             ORDER BY seq ASC`,
          )
          .all(...normalizeParams([conversationId, ...chunk])),
      );
      results.push(...rows);
    }
    return results.sort((a, b) => a.seq - b.seq);
  }

  markCompacted(messageIds: string[]): void {
    if (messageIds.length === 0) return;
    const stmt = this.db.prepare("UPDATE messages SET is_compacted = 1 WHERE id = ?");
    withTransaction(this.db, () => {
      for (const id of messageIds) stmt.run(id);
    });
  }

  getMessageCount(conversationId: string): number {
    const row = toPlainRow<{ count: number }>(
      this.db
        .prepare("SELECT COUNT(*) as count FROM messages WHERE conversation_id = ?")
        .get(conversationId),
    );
    return row?.count ?? 0;
  }

  getMaxMessageSeq(conversationId: string): number {
    const row = toPlainRow<{ max_seq: number | null }>(
      this.db
        .prepare("SELECT MAX(seq) as max_seq FROM messages WHERE conversation_id = ?")
        .get(conversationId),
    );
    return row?.max_seq ?? -1;
  }

  // ── Search ──────────────────────────────────────────────────────

  searchMessages(
    conversationId: string,
    query: string,
    opts?: { limit?: number; after?: string; before?: string },
  ): SearchResult[] {
    if (!query?.trim()) return [];

    const limit = Math.min(opts?.limit ?? 20, 100);

    if (this.fts5Available) {
      return this.searchFts5(conversationId, query, limit, opts?.after, opts?.before);
    }
    return this.searchLike(conversationId, query, limit, opts?.after, opts?.before);
  }

  private searchFts5(
    conversationId: string,
    query: string,
    limit: number,
    after?: string,
    before?: string,
  ): SearchResult[] {
    const sanitized = sanitizeFtsQuery(query);
    if (!sanitized) return [];

    let sql = `SELECT m.id, m.role, m.content_text, m.timestamp, m.seq
      FROM messages m JOIN messages_fts fts ON m.rowid = fts.rowid
      WHERE fts.messages_fts MATCH ? AND m.conversation_id = ?`;
    const params: unknown[] = [sanitized, conversationId];

    if (after) {
      const ts = new Date(after).getTime();
      if (!isNaN(ts)) {
        sql += " AND m.timestamp >= ?";
        params.push(ts);
      }
    }
    if (before) {
      const ts = new Date(before).getTime();
      if (!isNaN(ts)) {
        sql += " AND m.timestamp <= ?";
        params.push(ts);
      }
    }

    sql += " ORDER BY m.seq DESC LIMIT ?";
    params.push(limit);

    try {
      const rows = toPlainRows<SearchResult>(
        this.db.prepare(sql).all(...normalizeParams(params)),
      );
      return this.enrichWithSummaryInfo(rows);
    } catch {
      return this.searchLike(conversationId, query, limit, after, before);
    }
  }

  private searchLike(
    conversationId: string,
    query: string,
    limit: number,
    after?: string,
    before?: string,
  ): SearchResult[] {
    const escaped = query.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
    let sql = `SELECT id, role, content_text, timestamp, seq FROM messages
      WHERE conversation_id = ? AND content_text LIKE ? ESCAPE '\\'`;
    const params: unknown[] = [conversationId, `%${escaped}%`];

    if (after) {
      const ts = new Date(after).getTime();
      if (!isNaN(ts)) {
        sql += " AND timestamp >= ?";
        params.push(ts);
      }
    }
    if (before) {
      const ts = new Date(before).getTime();
      if (!isNaN(ts)) {
        sql += " AND timestamp <= ?";
        params.push(ts);
      }
    }

    sql += " ORDER BY seq DESC LIMIT ?";
    params.push(limit);

    const rows = toPlainRows<SearchResult>(
      this.db.prepare(sql).all(...normalizeParams(params)),
    );
    return this.enrichWithSummaryInfo(rows);
  }

  searchMessagesRegex(
    conversationId: string,
    pattern: string,
    opts?: { limit?: number; timeout?: number; after?: string; before?: string; onWarning?: (msg: string) => void },
  ): SearchResult[] {
    if (!pattern?.trim()) return [];

    const limit = Math.min(opts?.limit ?? 20, 100);
    const timeoutMs = opts?.timeout ?? 5000;
    const perCallTimeoutMs = Math.min(200, Math.max(50, timeoutMs));

    let safeRegex: ReturnType<typeof createSafeRegex>;
    try {
      safeRegex = createSafeRegex(pattern, "i", perCallTimeoutMs);
    } catch (e: any) {
      throw new Error(`Invalid regex pattern "${pattern}": ${e.message}`);
    }

    let sql = "SELECT id, role, content_text, timestamp, seq FROM messages WHERE conversation_id = ?";
    const params: unknown[] = [conversationId];
    if (opts?.after) {
      const ts = new Date(opts.after).getTime();
      if (!isNaN(ts)) {
        sql += " AND timestamp >= ?";
        params.push(ts);
      }
    }
    if (opts?.before) {
      const ts = new Date(opts.before).getTime();
      if (!isNaN(ts)) {
        sql += " AND timestamp <= ?";
        params.push(ts);
      }
    }
    sql += " ORDER BY seq DESC";

    const startTime = Date.now();
    const iter = this.db.prepare(sql).iterate(...normalizeParams(params));
    const CHUNK_SIZE = 50000;
    const CHUNK_OVERLAP = 256;

    const results: SearchResult[] = [];
    let lastTimeoutErr: RegexTimeoutError | null = null;
    let timedOutCount = 0;
    let budgetExceeded = false;

    for (const rawMsg of iter) {
      const remaining = timeoutMs - (Date.now() - startTime);
      if (remaining <= 0) {
        budgetExceeded = true;
        break;
      }
      const msg = toPlainRow<SearchResult>(rawMsg)!;
      const text = msg.content_text;

      let matched = false;
      try {
        if (text.length <= CHUNK_SIZE) {
          matched = safeRegex.test(text, Math.min(perCallTimeoutMs, remaining));
        } else {
          for (let offset = 0; offset < text.length; offset += CHUNK_SIZE - CHUNK_OVERLAP) {
            const chunkRemaining = timeoutMs - (Date.now() - startTime);
            if (chunkRemaining <= 0) {
              budgetExceeded = true;
              break;
            }
            if (safeRegex.test(text.slice(offset, offset + CHUNK_SIZE), Math.min(perCallTimeoutMs, chunkRemaining))) {
              matched = true;
              break;
            }
          }
        }
      } catch (e: any) {
        if (e instanceof RegexTimeoutError) {
          // Skip slow/pathological message and keep scanning remaining messages
          lastTimeoutErr = e;
          timedOutCount++;
          continue;
        }
        throw e;
      }

      if (matched) {
        results.push(msg);
        if (results.length >= limit) break;
      }
    }

    // If nothing matched and at least one message timed out on backtracking, surface the timeout error
    if (results.length === 0 && lastTimeoutErr) {
      throw lastTimeoutErr;
    }

    if (timedOutCount > 0) {
      opts?.onWarning?.(
        `⚠️ ${timedOutCount} message${timedOutCount === 1 ? "" : "s"} skipped due to regex timeout; results may be incomplete.`,
      );
    }
    if (budgetExceeded) {
      opts?.onWarning?.(
        `⚠️ Regex search reached the ${timeoutMs}ms time budget; older messages were not scanned.`,
      );
    }

    return this.enrichWithSummaryInfo(results);
  }

  searchSummaries(conversationId: string, query: string, limit: number = 20): Summary[] {
    if (!query?.trim()) return [];
    const clampedLimit = Math.min(Math.max(1, limit), 100);
    const tokens = query
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 16);
    if (tokens.length === 0) return [];

    // SQLite's built-in LIKE is case-insensitive only for ASCII characters.
    // For ASCII-only token queries, filter directly in SQL; for Unicode/Cyrillic queries,
    // apply full Unicode case-folding over the conversation's summaries.
    if (/^[\x00-\x7f]+$/.test(query)) {
      const clauses = tokens.map(() => "text LIKE ? ESCAPE '\\'").join(" AND ");
      const likeParams = tokens.map(
        (tok) => `%${tok.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")}%`,
      );
      return toPlainRows<Summary>(
        this.db
          .prepare(
            `SELECT * FROM summaries WHERE conversation_id = ? AND ${clauses} ORDER BY created_at DESC LIMIT ?`,
          )
          .all(...normalizeParams([conversationId, ...likeParams, clampedLimit])),
      );
    }

    const lowerTokens = tokens.map((t) => t.toLowerCase());
    const all = toPlainRows<Summary>(
      this.db
        .prepare("SELECT * FROM summaries WHERE conversation_id = ? ORDER BY created_at DESC")
        .all(conversationId),
    );
    const matches: Summary[] = [];
    for (const s of all) {
      const lowerText = s.text.toLowerCase();
      if (lowerTokens.every((tok) => lowerText.includes(tok))) {
        matches.push(s);
        if (matches.length >= clampedLimit) break;
      }
    }
    return matches;
  }

  private enrichWithSummaryInfo(results: SearchResult[]): SearchResult[] {
    if (results.length === 0) return results;

    const ids = results.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const sources = toPlainRows<{ source_id: string; summary_id: string; depth: number }>(
        this.db
          .prepare(
            `SELECT ss.source_id, s.id as summary_id, s.depth FROM summaries s
             JOIN summary_sources ss ON s.id = ss.summary_id
             WHERE ss.source_type = 'message' AND ss.source_id IN (${placeholders})`,
          )
          .all(...normalizeParams(chunk)),
      );

      const lookup = new Map(sources.map((s) => [s.source_id, { id: s.summary_id, depth: s.depth }]));
      for (const r of results) {
        const info = lookup.get(r.id);
        if (info) {
          r.summary_id = info.id;
          r.summary_depth = info.depth;
        }
      }
    }
    return results;
  }

  // ── Summaries (DAG) ─────────────────────────────────────────────

  createSummary(
    conversationId: string,
    depth: number,
    text: string,
    sources: SourceRef[],
    metadata?: Record<string, unknown>,
  ): Summary {
    const id = uuid();
    const now = new Date().toISOString();
    const tokenEst = Math.max(1, estimateTokens(text));
    const metadataJson = metadata ? JSON.stringify(metadata) : null;

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO summaries (id, conversation_id, depth, text, token_estimate, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(...normalizeParams([id, conversationId, depth, text, tokenEst, metadataJson, now]));

      const insertSource = this.db.prepare(
        `INSERT INTO summary_sources (summary_id, source_type, source_id, seq) VALUES (?, ?, ?, ?)`,
      );
      for (let i = 0; i < sources.length; i++) {
        insertSource.run(id, sources[i]!.source_type, sources[i]!.source_id, i);
      }
      this.touchConversation(conversationId);
    });

    return {
      id,
      conversation_id: conversationId,
      depth,
      text,
      token_estimate: tokenEst,
      metadata_json: metadataJson,
      created_at: now,
    };
  }

  /**
   * Atomically persist a leaf summary and mark its source messages compacted
   * in a single SQLite transaction.
   */
  recordLeafSummaryAndMarkCompacted(
    conversationId: string,
    text: string,
    messages: StoredMessage[],
  ): Summary {
    const sources: SourceRef[] = messages.map((m) => ({
      source_type: "message" as const,
      source_id: m.id,
    }));
    const metadata =
      messages.length > 0
        ? {
            messageRange: {
              from: messages[0]!.seq,
              to: messages[messages.length - 1]!.seq,
            },
          }
        : undefined;

    return withTransaction(this.db, () => {
      const summary = this.createSummary(conversationId, 0, text, sources, metadata);
      this.markCompacted(messages.map((m) => m.id));
      return summary;
    });
  }

  getSummary(id: string, conversationId?: string): Summary | null {
    if (conversationId !== undefined) {
      return (
        toPlainRow<Summary>(
          this.db
            .prepare("SELECT * FROM summaries WHERE id = ? AND conversation_id = ?")
            .get(id, conversationId),
        ) ?? null
      );
    }
    return (
      toPlainRow<Summary>(this.db.prepare("SELECT * FROM summaries WHERE id = ?").get(id)) ?? null
    );
  }

  getSummaryParents(summaryId: string): Summary[] {
    return toPlainRows<Summary>(
      this.db
        .prepare(
          `SELECT s.* FROM summaries s JOIN summary_sources ss ON s.id = ss.summary_id
           WHERE ss.source_type = 'summary' AND ss.source_id = ? ORDER BY s.depth ASC`,
        )
        .all(summaryId),
    );
  }

  getSummarySources(summaryId: string): { source_type: string; source_id: string; seq: number }[] {
    return toPlainRows<{ source_type: string; source_id: string; seq: number }>(
      this.db
        .prepare("SELECT source_type, source_id, seq FROM summary_sources WHERE summary_id = ? ORDER BY seq ASC")
        .all(summaryId),
    );
  }

  getSummaryLineage(summaryId: string): Summary[] {
    const lineage: Summary[] = [];
    const visited = new Set<string>();
    let currentId = summaryId;
    while (true) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const parents = this.getSummaryParents(currentId);
      if (parents.length === 0) break;
      const parent = parents.reduce((a, b) => (a.depth > b.depth ? a : b));
      lineage.push(parent);
      currentId = parent.id;
    }
    return lineage;
  }

  getSummariesByDepth(conversationId: string, depth: number): Summary[] {
    return toPlainRows<Summary>(
      this.db
        .prepare("SELECT * FROM summaries WHERE conversation_id = ? AND depth = ? ORDER BY rowid ASC")
        .all(conversationId, depth),
    );
  }

  /**
   * Check whether a summary belongs to the active session branch (for /tree branch isolation).
   * - Imported external Pi compaction summaries belong if their `sourceCompactionEntryId` is on the branch.
   * - Message-backed summaries belong if their messages with non-null `entry_id` are on the branch.
   * - Higher-depth summaries belong if ALL their child summaries belong to the branch.
   */
  isSummaryOnActiveBranch(
    summary: Summary,
    activeBranchEntryIds: Set<string>,
    visited: Set<string> = new Set(),
  ): boolean {
    if (visited.has(summary.id)) return true;
    visited.add(summary.id);

    if (summary.metadata_json) {
      try {
        const meta = JSON.parse(summary.metadata_json);
        if (typeof meta?.sourceCompactionEntryId === "string") {
          return activeBranchEntryIds.has(meta.sourceCompactionEntryId);
        }
      } catch {
        // Ignore malformed metadata
      }
    }

    const sources = this.getSummarySources(summary.id);
    if (sources.length === 0) return true;

    const msgSources = sources.filter((s) => s.source_type === "message").map((s) => s.source_id);
    if (msgSources.length > 0) {
      const msgs = this.getMessagesByIds(msgSources);
      const withEntryId = msgs.filter((m) => m.entry_id !== null);
      if (withEntryId.length === 0) return true; // Legacy rows without entry_id
      return withEntryId.every((m) => activeBranchEntryIds.has(m.entry_id!));
    }

    const childSummarySources = sources.filter((s) => s.source_type === "summary").map((s) => s.source_id);
    if (childSummarySources.length > 0) {
      for (const childId of childSummarySources) {
        const child = this.getSummary(childId, summary.conversation_id);
        if (!child) continue;
        if (!this.isSummaryOnActiveBranch(child, activeBranchEntryIds, visited)) {
          return false;
        }
      }
      return true;
    }

    return true;
  }

  /**
   * Recursively collect all leaf coverage identifiers for a summary node:
   * - message IDs from `source_type === 'message'`
   * - synthetic `import:<sourceCompactionEntryId>` tokens for imported Pi / forked compaction summaries
   *   so a D1+ node wrapping an imported summary is never treated as a subset of a node without it.
   */
  private collectCoveredMessageIds(
    summaryId: string,
    conversationId: string,
    out: Set<string> = new Set(),
    visited: Set<string> = new Set(),
  ): Set<string> {
    if (visited.has(summaryId)) return out;
    visited.add(summaryId);

    const summary = this.getSummary(summaryId, conversationId);
    if (summary?.metadata_json) {
      try {
        const meta = JSON.parse(summary.metadata_json);
        if (typeof meta?.sourceCompactionEntryId === "string" && meta.sourceCompactionEntryId) {
          out.add(`import:${meta.sourceCompactionEntryId}`);
        }
      } catch {
        // Ignore malformed metadata
      }
    }

    const sources = this.getSummarySources(summaryId);
    for (const src of sources) {
      if (src.source_type === "message") {
        out.add(src.source_id);
      } else if (src.source_type === "summary") {
        this.collectCoveredMessageIds(src.source_id, conversationId, out, visited);
      }
    }
    return out;
  }

  /**
   * Collect the active-branch frontier descending from `summary`.
   * If `summary` lies wholly on `activeBranchEntryIds`, include it ONLY if no parent
   * summary also lies wholly on `activeBranchEntryIds` (prevents duplicating trunk nodes
   * that have both a mixed parent from an abandoned branch and a clean parent on the active branch).
   * Otherwise, descend into child summaries for mixed D1+ nodes.
   */
  private collectActiveBranchFrontier(
    summary: Summary,
    activeBranchEntryIds: Set<string>,
    out: Map<string, Summary>,
    visited: Set<string>,
  ): void {
    if (visited.has(summary.id)) return;
    visited.add(summary.id);

    if (this.isSummaryOnActiveBranch(summary, activeBranchEntryIds)) {
      const parents = this.getSummaryParents(summary.id);
      const coveredByActiveParent = parents.some((p) =>
        this.isSummaryOnActiveBranch(p, activeBranchEntryIds),
      );
      if (!coveredByActiveParent) {
        out.set(summary.id, summary);
      }
      return;
    }

    // Descend into child summary sources for mixed D1+ nodes
    const childSources = this.getSummarySources(summary.id).filter((s) => s.source_type === "summary");
    for (const src of childSources) {
      const child = this.getSummary(src.source_id, summary.conversation_id);
      if (child) {
        this.collectActiveBranchFrontier(child, activeBranchEntryIds, out, visited);
      }
    }
  }

  /**
   * Drop redundant frontier summaries whose entire covered message set is already a subset
   * of another frontier summary (e.g. after /tree returns to an earlier branch where both a
   * trunk-only D0 and a broader branch D0 lie on the active branch).
   */
  private deduplicateSubsumedFrontier(conversationId: string, rows: Summary[]): Summary[] {
    if (rows.length <= 1) return rows;

    const coveredSets = rows.map((s) => this.collectCoveredMessageIds(s.id, conversationId));
    const keep: Summary[] = [];

    for (let i = 0; i < rows.length; i++) {
      const setA = coveredSets[i]!;
      if (setA.size === 0) {
        // Imported external summaries have no direct message links — always keep
        keep.push(rows[i]!);
        continue;
      }

      let subsumed = false;
      for (let j = 0; j < rows.length; j++) {
        if (i === j) continue;
        const setB = coveredSets[j]!;
        if (setB.size < setA.size) continue;
        // On equal coverage sets, prefer higher depth, or later-created node (larger index)
        if (setB.size === setA.size) {
          const depthA = rows[i]!.depth;
          const depthB = rows[j]!.depth;
          if (depthB < depthA || (depthB === depthA && j < i)) continue;
        }

        let allInB = true;
        for (const msgId of setA) {
          if (!setB.has(msgId)) {
            allInB = false;
            break;
          }
        }
        if (allInB) {
          subsumed = true;
          break;
        }
      }

      if (!subsumed) {
        keep.push(rows[i]!);
      }
    }

    return keep;
  }

  getUnconsumedSummariesByDepth(
    conversationId: string,
    depth: number,
    activeBranchEntryIds?: Set<string>,
  ): Summary[] {
    if (!activeBranchEntryIds) {
      return toPlainRows<Summary>(
        this.db
          .prepare(
            `SELECT s.* FROM summaries s
             WHERE s.conversation_id = ? AND s.depth = ?
               AND NOT EXISTS (
                 SELECT 1 FROM summary_sources ss
                 WHERE ss.source_id = s.id AND ss.source_type = 'summary'
               )
             ORDER BY s.rowid ASC`,
          )
          .all(conversationId, depth),
      );
    }

    // On an active branch, a summary at `depth` is unconsumed if it belongs to the active
    // branch AND none of its parent summaries belong wholly to the active branch.
    const allAtDepth = this.getSummariesByDepth(conversationId, depth);
    return allAtDepth.filter((s) => {
      if (!this.isSummaryOnActiveBranch(s, activeBranchEntryIds)) return false;
      const parents = this.getSummaryParents(s.id);
      return !parents.some((p) => this.isSummaryOnActiveBranch(p, activeBranchEntryIds));
    });
  }

  /**
   * Return the active DAG frontier: ALL unconsumed summaries across ALL depths
   * belonging to the active branch, sorted chronologically by covered message seq range.
   * For mixed D1+ summaries spanning active + abandoned branches, descends to preserve
   * clean child summaries from the shared trunk.
   */
  getActiveFrontierSummaries(
    conversationId: string,
    activeBranchEntryIds?: Set<string>,
  ): Summary[] {
    const allUnconsumed = toPlainRows<Summary>(
      this.db
        .prepare(
          `SELECT s.* FROM summaries s
           WHERE s.conversation_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM summary_sources ss
               WHERE ss.source_id = s.id AND ss.source_type = 'summary'
             )
           ORDER BY s.rowid ASC`,
        )
        .all(conversationId),
    );

    let rows: Summary[];
    if (!activeBranchEntryIds) {
      rows = allUnconsumed;
    } else {
      const collected = new Map<string, Summary>();
      const visited = new Set<string>();
      for (const top of allUnconsumed) {
        this.collectActiveBranchFrontier(top, activeBranchEntryIds, collected, visited);
      }
      rows = this.deduplicateSubsumedFrontier(conversationId, Array.from(collected.values()));
    }

    const indexed = rows.map((summary, idx) => ({
      summary,
      idx,
      range: this.getSummaryMessageRange(summary.id, summary),
    }));

    indexed.sort((a, b) => {
      const aFrom = a.range?.from ?? Number.MAX_SAFE_INTEGER;
      const bFrom = b.range?.from ?? Number.MAX_SAFE_INTEGER;
      if (aFrom !== bFrom) return aFrom - bFrom;
      return a.idx - b.idx;
    });

    return indexed.map((item) => item.summary);
  }

  /**
   * Resolve the message seq range [from, to] covered by a summary.
   * Uses O(1) metadata_json when present, with cycle-safe recursive fallback for legacy nodes.
   */
  getSummaryMessageRange(
    summaryId: string,
    prefetched?: Summary,
    visited: Set<string> = new Set(),
  ): MessageRange | null {
    if (visited.has(summaryId)) return null;
    visited.add(summaryId);

    const summary = prefetched ?? this.getSummary(summaryId);
    if (!summary) return null;

    const fromMeta = parseMessageRange(summary.metadata_json);
    if (fromMeta) return fromMeta;

    const sources = this.getSummarySources(summaryId);
    if (sources.length === 0) return null;

    let minSeq = Infinity;
    let maxSeq = -Infinity;

    const msgIds = sources.filter((s) => s.source_type === "message").map((s) => s.source_id);
    if (msgIds.length > 0) {
      const msgs = this.getMessagesByIds(msgIds);
      for (const m of msgs) {
        if (m.seq < minSeq) minSeq = m.seq;
        if (m.seq > maxSeq) maxSeq = m.seq;
      }
    }

    const childSummaryIds = sources.filter((s) => s.source_type === "summary").map((s) => s.source_id);
    for (const childId of childSummaryIds) {
      const childRange = this.getSummaryMessageRange(childId, undefined, visited);
      if (childRange) {
        if (childRange.from < minSeq) minSeq = childRange.from;
        if (childRange.to > maxSeq) maxSeq = childRange.to;
      }
    }

    return minSeq <= maxSeq ? { from: minSeq, to: maxSeq } : null;
  }

  getMaxDepth(conversationId: string): number {
    const row = toPlainRow<{ max_depth: number | null }>(
      this.db
        .prepare("SELECT MAX(depth) as max_depth FROM summaries WHERE conversation_id = ?")
        .get(conversationId),
    );
    return row?.max_depth ?? -1;
  }

  getAllSummaries(conversationId: string, limit: number = 100): Summary[] {
    return toPlainRows<Summary>(
      this.db
        .prepare("SELECT * FROM summaries WHERE conversation_id = ? ORDER BY depth DESC, rowid DESC LIMIT ?")
        .all(conversationId, limit),
    );
  }

  getLatestSummaryPerDepth(conversationId: string): Summary[] {
    return toPlainRows<Summary>(
      this.db
        .prepare(
          `SELECT s.* FROM summaries s
           INNER JOIN (SELECT depth, MAX(rowid) as max_rowid FROM summaries WHERE conversation_id = ? GROUP BY depth)
           latest ON s.depth = latest.depth AND s.rowid = latest.max_rowid
           WHERE s.conversation_id = ? ORDER BY s.depth DESC`,
        )
        .all(conversationId, conversationId),
    );
  }

  getStats(conversationId: string): LcmStats {
    const msgCount = this.getMessageCount(conversationId);
    const summaryRow = toPlainRow<{ count: number }>(
      this.db
        .prepare("SELECT COUNT(*) as count FROM summaries WHERE conversation_id = ?")
        .get(conversationId),
    );
    const maxDepth = this.getMaxDepth(conversationId);
    let dbSizeBytes = 0;
    try {
      const sizeRow = toPlainRow<{ size: number }>(
        this.db
          .prepare("SELECT page_count * page_size as size FROM pragma_page_count(), pragma_page_size()")
          .get(),
      );
      dbSizeBytes = sizeRow?.size ?? 0;
    } catch {
      // Ignore pragma errors
    }

    return {
      messages: msgCount,
      summaries: summaryRow?.count ?? 0,
      maxDepth: Math.max(0, maxDepth),
      dbSizeBytes,
    };
  }
}

export function parseMessageRange(metadataJson: string | null): MessageRange | null {
  if (!metadataJson) return null;
  try {
    const parsed = JSON.parse(metadataJson);
    const mr = parsed?.messageRange;
    if (
      mr &&
      typeof mr.from === "number" &&
      typeof mr.to === "number" &&
      Number.isFinite(mr.from) &&
      Number.isFinite(mr.to)
    ) {
      return { from: mr.from, to: mr.to };
    }
  } catch {
    // Malformed metadata
  }
  return null;
}

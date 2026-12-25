/**
 * CompactionEngine: two-phase DAG compaction (leaf + condensed) with:
 * - Per-conversation mutex (no concurrent duplicate summaries)
 * - Strict cut-point scoping (only compacts messages before firstKeptEntryId)
 * - Exact prompt-serialized token chunking (clamped to active contextWindow)
 * - Atomic leaf persistence (createSummary + markCompacted in one transaction)
 * - No-hole guarantee on chunk failure (returns firstUncompactedEntryId so caller
 *   can clamp firstKeptEntryId back and keep failed range verbatim in raw context)
 * - End-to-end messageRange propagation across D0 -> D1 -> D2+
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { LcmConfig } from "../config.js";
import type { LcmStore, MessageRange, SourceRef, StoredMessage } from "../db/store.js";
import { mapConcurrent } from "../utils.js";
import { assembleSummary } from "./assembler.js";
import {
  buildCondensedD1Prompt,
  buildCondensedD2PlusPrompt,
  buildLeafPrompt,
  estimatePromptTokensForMessage,
  serializeMessagesForPrompt,
  type PromptSerializationOptions,
} from "./prompts.js";
import { combineUsage } from "./summarizer.js";

const MAX_CONDENSE_PASSES = 10;

export interface SummarizeCallOutput {
  text: string;
  usage?: Usage;
}

export interface CompactionDeps {
  summarize: (prompt: string, signal?: AbortSignal) => Promise<string | SummarizeCallOutput>;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
}

export interface CompactOptions {
  /** Only compact uncompacted messages belonging to these branch entry IDs (strictly before cut). */
  targetEntryIds?: string[];
  /** Alternative upper bound by seq (exclusive) when entry IDs are unavailable. */
  maxSeqExclusive?: number;
  /** Active model context window, used to clamp leafChunkTokens safely. */
  contextWindow?: number;
  /** Verbatim user prompt for the active split turn (included as Current Task). */
  currentTaskPrompt?: string;
  /** Active branch entry IDs for /tree branch isolation in condensation and assembly. */
  activeBranchEntryIds?: Set<string>;
  /** Optional custom focus instructions from `/compact <instructions>`. */
  customInstructions?: string;
}

export interface CompactionRunResult {
  summary: string;
  usage?: Usage;
  chunksCreated: number;
  chunksFailed: number;
  /**
   * If a leaf chunk failed mid-pass, the entry_id of the first message in that failed chunk.
   * Callers should move `firstKeptEntryId` back to <= this entry so no context hole is created.
   */
  firstUncompactedEntryId?: string | null;
  firstUncompactedSeq?: number;
}

export type CompactionOutcome = "compacted" | "reused" | "skipped" | "failed" | "aborted";

export class CompactionEngine {
  private store: LcmStore;
  private config: LcmConfig;
  private locks = new Map<string, Promise<CompactionRunResult | null>>();
  private lastOutcomes = new Map<string, CompactionOutcome>();

  constructor(store: LcmStore, config: LcmConfig) {
    this.store = store;
    this.config = config;
  }

  /** Returns the outcome classification of the most recent compact() run for a conversation. */
  getLastOutcome(conversationId: string): CompactionOutcome | undefined {
    return this.lastOutcomes.get(conversationId);
  }

  /** Serialize compaction calls per conversation. */
  async compact(
    conversationId: string,
    deps: CompactionDeps,
    signal?: AbortSignal,
    options?: CompactOptions,
  ): Promise<CompactionRunResult | null> {
    const prev = this.locks.get(conversationId) ?? Promise.resolve(null);
    const current = prev
      .catch(() => null)
      .then(() => this.doCompact(conversationId, deps, signal, options));
    this.locks.set(conversationId, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(conversationId) === current) {
        this.locks.delete(conversationId);
      }
    }
  }

  private getSerializationOpts(): PromptSerializationOptions {
    return {
      toolResultMaxChars: this.config.toolResultMaxChars,
      userAssistantMaxChars: this.config.userAssistantMaxChars,
    };
  }

  private resolveEffectiveChunkTokens(contextWindow?: number): number {
    if (!contextWindow || contextWindow <= 0) {
      return this.config.leafChunkTokens;
    }
    const maxSafeChunk = Math.max(
      2000,
      Math.floor((contextWindow - this.config.summarizerMaxTokens - 4096) * 0.8),
    );
    return Math.min(this.config.leafChunkTokens, maxSafeChunk);
  }

  private async invokeSummarize(
    deps: CompactionDeps,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<SummarizeCallOutput> {
    const out = await deps.summarize(prompt, signal);
    if (typeof out === "string") {
      return { text: out };
    }
    return out;
  }

  private async doCompact(
    conversationId: string,
    deps: CompactionDeps,
    signal?: AbortSignal,
    options?: CompactOptions,
  ): Promise<CompactionRunResult | null> {
    const uncompacted =
      options?.targetEntryIds !== undefined
        ? options.activeBranchEntryIds
          ? this.store.getUncoveredMessagesByEntryIds(
              conversationId,
              options.targetEntryIds,
              options.activeBranchEntryIds,
            )
          : this.store.getUncompactedMessagesByEntryIds(conversationId, options.targetEntryIds)
        : this.store.getUncompactedMessages(conversationId, options?.maxSeqExclusive);

    const serializationOpts = this.getSerializationOpts();
    const effectiveChunkTokens = this.resolveEffectiveChunkTokens(options?.contextWindow);

    const uncompactedPromptTokens = uncompacted.reduce(
      (sum, msg) => sum + estimatePromptTokensForMessage(msg, serializationOpts),
      0,
    );

    // If all target messages are already compacted in the DAG, reuse the existing active frontier
    // instead of returning null (which would trigger Pi's default compaction and overwrite LCM!).
    if (uncompacted.length === 0) {
      const existingFrontier = this.store.getActiveFrontierSummaries(
        conversationId,
        options?.activeBranchEntryIds,
      );
      if (existingFrontier.length === 0) {
        this.lastOutcomes.set(conversationId, "skipped");
        return null;
      }
      const summary = assembleSummary(
        this.store,
        conversationId,
        this.config.maxSummaryTokens,
        {
          currentTaskPrompt: options?.currentTaskPrompt,
          activeBranchEntryIds: options?.activeBranchEntryIds,
        },
      );
      this.lastOutcomes.set(conversationId, "reused");
      return {
        summary,
        chunksCreated: 0,
        chunksFailed: 0,
      };
    }

    // Trigger if enough messages OR enough prompt tokens (e.g. a few huge read/bash outputs)
    const minTokenTrigger = Math.min(effectiveChunkTokens, 12000);
    const hasEnoughToCompact =
      uncompacted.length >= this.config.minMessagesForCompaction ||
      (uncompacted.length >= 2 && uncompactedPromptTokens >= minTokenTrigger);

    if (!hasEnoughToCompact) {
      deps.notify(
        `LCM: Only ${uncompacted.length} uncompacted messages (~${uncompactedPromptTokens} tok), skipping DAG compaction`,
        "info",
      );
      this.lastOutcomes.set(conversationId, "skipped");
      return null;
    }

    deps.notify(`LCM: Compacting ${uncompacted.length} messages into leaf summaries...`, "info");

    const leafOutcome = await this.leafPass(
      conversationId,
      uncompacted,
      deps,
      effectiveChunkTokens,
      serializationOpts,
      signal,
      options?.customInstructions,
    );

    if (signal?.aborted) {
      this.lastOutcomes.set(conversationId, "aborted");
      return null;
    }

    // If zero leaf chunks succeeded and we failed on chunk 0, do NOT return a compaction
    // that would discard unsummarized messages from Pi's context.
    if (leafOutcome.chunksCreated === 0 && leafOutcome.chunksFailed > 0) {
      this.lastOutcomes.set(conversationId, "failed");
      return null;
    }

    const condensedUsage = await this.condensedPass(
      conversationId,
      deps,
      signal,
      options?.activeBranchEntryIds,
      options?.customInstructions,
    );

    if (signal?.aborted) {
      this.lastOutcomes.set(conversationId, "aborted");
      return null;
    }

    const summary = assembleSummary(
      this.store,
      conversationId,
      this.config.maxSummaryTokens,
      {
        currentTaskPrompt: options?.currentTaskPrompt,
        activeBranchEntryIds: options?.activeBranchEntryIds,
      },
    );

    this.lastOutcomes.set(conversationId, "compacted");
    return {
      summary,
      usage: combineUsage(leafOutcome.usage, condensedUsage),
      chunksCreated: leafOutcome.chunksCreated,
      chunksFailed: leafOutcome.chunksFailed,
      ...(leafOutcome.firstUncompactedSeq !== undefined
        ? {
            firstUncompactedEntryId: leafOutcome.firstUncompactedEntryId,
            firstUncompactedSeq: leafOutcome.firstUncompactedSeq,
          }
        : {}),
    };
  }

  // ── Leaf Pass ─────────────────────────────────────────────────

  private async leafPass(
    conversationId: string,
    messages: StoredMessage[],
    deps: CompactionDeps,
    chunkTokenBudget: number,
    serializationOpts: PromptSerializationOptions,
    signal?: AbortSignal,
    customInstructions?: string,
  ): Promise<{
    chunksCreated: number;
    chunksFailed: number;
    usage?: Usage;
    firstUncompactedEntryId?: string | null;
    firstUncompactedSeq?: number;
  }> {
    const chunks = this.chunkMessages(messages, chunkTokenBudget, serializationOpts);

    deps.notify(
      `LCM: Processing ${chunks.length} chunk${chunks.length === 1 ? "" : "s"} (concurrency ${this.config.leafPassConcurrency})...`,
      "info",
    );

    // Fail-fast flag: once a chunk fails, stop firing additional wasted LLM calls for later chunks
    // (since contiguous prefix persistence stops at the first failed chunk anyway).
    let failedFast = false;

    const results = await mapConcurrent(
      chunks,
      this.config.leafPassConcurrency,
      async (chunk) => {
        if (signal?.aborted) throw new Error("Aborted");
        if (failedFast) {
          return { chunk, summaryText: "", usage: undefined, failed: true };
        }

        const serialized = serializeMessagesForPrompt(chunk, serializationOpts);
        const prompt = buildLeafPrompt(serialized, customInstructions);

        try {
          const out = await this.invokeSummarize(deps, prompt, signal);
          if (!out.text || out.text.trim().length === 0) {
            failedFast = true;
            return { chunk, summaryText: "", usage: out.usage, failed: true };
          }
          return { chunk, summaryText: out.text.trim(), usage: out.usage, failed: false };
        } catch {
          failedFast = true;
          return { chunk, summaryText: "", usage: undefined, failed: true };
        }
      },
    );

    let chunksCreated = 0;
    let chunksFailed = 0;
    let totalUsage: Usage | undefined;
    let firstUncompactedEntryId: string | null | undefined;
    let firstUncompactedSeq: number | undefined;

    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      const chunk = chunks[i]!;

      if (result.status === "rejected" || result.value.failed) {
        chunksFailed++;
        if (firstUncompactedSeq === undefined) {
          firstUncompactedSeq = chunk[0]!.seq;
          firstUncompactedEntryId = chunk[0]!.entry_id;
        }
        deps.notify(
          `LCM: Summarization failed for messages ${chunk[0]!.seq}-${chunk[chunk.length - 1]!.seq}, preserving raw tail for retry`,
          "warning",
        );
        // Stop persisting subsequent chunks to keep compacted prefix contiguous (no seq holes)
        break;
      }

      const { summaryText, usage } = result.value;
      totalUsage = combineUsage(totalUsage, usage);
      this.store.recordLeafSummaryAndMarkCompacted(conversationId, summaryText, chunk);
      chunksCreated++;
    }

    return {
      chunksCreated,
      chunksFailed,
      usage: totalUsage,
      firstUncompactedEntryId,
      firstUncompactedSeq,
    };
  }

  // ── Condensed Pass ────────────────────────────────────────────

  private async condensedPass(
    conversationId: string,
    deps: CompactionDeps,
    signal?: AbortSignal,
    activeBranchEntryIds?: Set<string>,
    customInstructions?: string,
  ): Promise<Usage | undefined> {
    let didCondense = true;
    let passes = 0;
    let totalUsage: Usage | undefined;

    while (didCondense && passes < MAX_CONDENSE_PASSES) {
      didCondense = false;
      passes++;

      for (let depth = 0; depth < this.config.maxDepth; depth++) {
        if (signal?.aborted) return totalUsage;

        const unconsumed = this.store.getUnconsumedSummariesByDepth(
          conversationId,
          depth,
          activeBranchEntryIds,
        );
        if (unconsumed.length < this.config.condensationThreshold) continue;

        const toCondense = unconsumed.slice(0, this.config.condensationThreshold);

        deps.notify(
          `LCM: Condensing ${toCondense.length} D${depth} summaries into D${depth + 1}...`,
          "info",
        );

        const combinedText = toCondense.map((s) => s.text).join("\n\n---\n\n");
        const prompt =
          depth + 1 === 1
            ? buildCondensedD1Prompt(combinedText, customInstructions)
            : buildCondensedD2PlusPrompt(depth + 1, combinedText);

        let out: SummarizeCallOutput;
        try {
          out = await this.invokeSummarize(deps, prompt, signal);
          if (!out.text || out.text.trim().length === 0) {
            throw new Error("Empty condensed summary");
          }
        } catch {
          deps.notify(`LCM: Condensation at D${depth + 1} failed, will retry next cycle`, "warning");
          return totalUsage;
        }

        totalUsage = combineUsage(totalUsage, out.usage);

        const sources: SourceRef[] = toCondense.map((s) => ({
          source_type: "summary" as const,
          source_id: s.id,
        }));

        // Propagate end-to-end seq range across condensed DAG nodes
        const messageRange = this.computeCombinedRange(toCondense.map((s) => s.id));

        this.store.createSummary(conversationId, depth + 1, out.text.trim(), sources, {
          sourceSummaryIds: toCondense.map((s) => s.id),
          ...(messageRange ? { messageRange } : {}),
        });

        didCondense = true;
      }
    }

    if (passes >= MAX_CONDENSE_PASSES) {
      deps.notify("LCM: Condensation hit pass limit, will continue next cycle", "warning");
    }

    return totalUsage;
  }

  private computeCombinedRange(summaryIds: string[]): MessageRange | null {
    let minFrom = Infinity;
    let maxTo = -Infinity;
    for (const id of summaryIds) {
      const range = this.store.getSummaryMessageRange(id);
      if (range) {
        if (range.from < minFrom) minFrom = range.from;
        if (range.to > maxTo) maxTo = range.to;
      }
    }
    return minFrom <= maxTo ? { from: minFrom, to: maxTo } : null;
  }

  private chunkMessages(
    messages: StoredMessage[],
    tokenBudget: number,
    serializationOpts: PromptSerializationOptions,
  ): StoredMessage[][] {
    const chunks: StoredMessage[][] = [];
    let current: StoredMessage[] = [];
    let tokens = 0;

    for (const msg of messages) {
      const msgTokens = estimatePromptTokensForMessage(msg, serializationOpts);
      if (tokens + msgTokens > tokenBudget && current.length > 0) {
        chunks.push(current);
        current = [];
        tokens = 0;
      }
      current.push(msg);
      tokens += msgTokens;
    }

    if (current.length > 0) chunks.push(current);
    return chunks;
  }
}

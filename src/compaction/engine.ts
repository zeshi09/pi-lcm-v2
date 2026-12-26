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

  private computeMaxSafeChunkTokens(contextWindow?: number): number | undefined {
    if (!contextWindow || contextWindow <= 0) {
      return undefined;
    }
    return Math.max(
      2000,
      Math.floor((contextWindow - this.config.summarizerMaxTokens - 4096) * 0.8),
    );
  }

  private resolveEffectiveChunkTokens(contextWindow?: number): number {
    const maxSafeChunk = this.computeMaxSafeChunkTokens(contextWindow);
    if (maxSafeChunk === undefined) {
      return this.config.leafChunkTokens;
    }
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
    const maxSafeChunkTokens = this.computeMaxSafeChunkTokens(options?.contextWindow);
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

    // Trigger if enough messages, enough prompt tokens (e.g. a few huge read/bash outputs),
    // OR earlier target messages before the cut point were already incrementally compacted
    // (e.g. resuming after an aborted multi-chunk pass where only a small uncompacted tail remains).
    const minTokenTrigger = Math.min(effectiveChunkTokens, 12000);
    const hasPrecompactedTargets =
      options?.targetEntryIds !== undefined && options.targetEntryIds.length > uncompacted.length;
    const hasEnoughToCompact =
      hasPrecompactedTargets ||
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
      maxSafeChunkTokens,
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
    maxSafeChunkTokens: number | undefined,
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
    const chunks = this.chunkMessages(
      messages,
      chunkTokenBudget,
      serializationOpts,
      maxSafeChunkTokens,
    );

    deps.notify(
      `LCM: Processing ${chunks.length} chunk${chunks.length === 1 ? "" : "s"} (concurrency ${this.config.leafPassConcurrency})...`,
      "info",
    );

    type SlotState =
      | { status: "pending" }
      | { status: "ok"; summaryText: string; usage?: Usage }
      | { status: "failed"; aborted: boolean };

    const slotStates: SlotState[] = chunks.map(() => ({ status: "pending" }));
    let failedFast = false;
    let commitStopped = false;
    let nextCommitIdx = 0;

    let chunksCreated = 0;
    let chunksFailed = 0;
    let totalUsage: Usage | undefined;
    let firstUncompactedEntryId: string | null | undefined;
    let firstUncompactedSeq: number | undefined;

    // Commit completed chunks immediately in contiguous chronological order (0, 1, 2, ...)
    // so multi-minute local compactions persist progress incrementally without seq holes.
    const flushContiguousPrefix = () => {
      while (!commitStopped && nextCommitIdx < chunks.length) {
        const slot = slotStates[nextCommitIdx]!;
        if (slot.status === "pending") break;
        const chunk = chunks[nextCommitIdx]!;

        if (slot.status === "failed") {
          commitStopped = true;
          if (!slot.aborted && !signal?.aborted) {
            chunksFailed++;
            if (firstUncompactedSeq === undefined) {
              firstUncompactedSeq = chunk[0]!.seq;
              firstUncompactedEntryId = chunk[0]!.entry_id;
            }
            deps.notify(
              `LCM: Summarization failed for messages ${chunk[0]!.seq}-${chunk[chunk.length - 1]!.seq}, preserving raw tail for retry`,
              "warning",
            );
          }
          break;
        }

        totalUsage = combineUsage(totalUsage, slot.usage);
        this.store.recordLeafSummaryAndMarkCompacted(conversationId, slot.summaryText, chunk);
        chunksCreated++;
        nextCommitIdx++;
      }
    };

    await mapConcurrent(
      chunks,
      this.config.leafPassConcurrency,
      async (chunk, index) => {
        if (signal?.aborted) {
          failedFast = true;
          slotStates[index] = { status: "failed", aborted: true };
          flushContiguousPrefix();
          return;
        }
        if (failedFast) {
          slotStates[index] = { status: "failed", aborted: false };
          flushContiguousPrefix();
          return;
        }

        const serialized = serializeMessagesForPrompt(chunk, serializationOpts);
        const prompt = buildLeafPrompt(serialized, customInstructions);

        try {
          const out = await this.invokeSummarize(deps, prompt, signal);
          if (signal?.aborted) {
            failedFast = true;
            slotStates[index] = { status: "failed", aborted: true };
            flushContiguousPrefix();
            return;
          }
          if (!out.text || out.text.trim().length === 0) {
            failedFast = true;
            slotStates[index] = { status: "failed", aborted: false };
            flushContiguousPrefix();
            return;
          }
          slotStates[index] = { status: "ok", summaryText: out.text.trim(), usage: out.usage };
          flushContiguousPrefix();
        } catch {
          failedFast = true;
          slotStates[index] = { status: "failed", aborted: Boolean(signal?.aborted) };
          flushContiguousPrefix();
        }
      },
    );

    flushContiguousPrefix();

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
    maxSafeChunkTokens?: number,
  ): StoredMessage[][] {
    const chunks: StoredMessage[][] = [];
    const chunkTokens: number[] = [];
    let current: StoredMessage[] = [];
    let tokens = 0;

    for (const msg of messages) {
      const msgTokens = estimatePromptTokensForMessage(msg, serializationOpts);
      if (tokens + msgTokens > tokenBudget && current.length > 0) {
        chunks.push(current);
        chunkTokens.push(tokens);
        current = [];
        tokens = 0;
      }
      current.push(msg);
      tokens += msgTokens;
    }

    if (current.length > 0) {
      chunks.push(current);
      chunkTokens.push(tokens);
    }

    // Avoid firing an entire LLM call on a tiny 1-2 message residual tail (e.g. a single trailing toolResult):
    // 1. Merge into the previous chunk if combined size fits within 18% slack (and active window ceiling).
    // 2. Otherwise rebalance the final two chunks evenly so both contain >= 2 messages and <= tokenBudget.
    if (chunks.length >= 2) {
      const tailIdx = chunks.length - 1;
      const prevIdx = chunks.length - 2;
      const tail = chunks[tailIdx]!;
      const prev = chunks[prevIdx]!;
      const tailToks = chunkTokens[tailIdx]!;
      const prevToks = chunkTokens[prevIdx]!;

      if (tail.length <= 2 && tailToks <= Math.floor(tokenBudget * 0.45)) {
        const mergeCeiling = Math.min(
          maxSafeChunkTokens ?? Infinity,
          Math.floor(tokenBudget * 1.18),
        );
        if (prevToks + tailToks <= mergeCeiling) {
          prev.push(...tail);
          chunks.pop();
        } else {
          const combined = [...prev, ...tail];
          if (combined.length >= 4) {
            const msgToks = combined.map((m) =>
              estimatePromptTokensForMessage(m, serializationOpts),
            );
            const totalCombined = msgToks.reduce((a, b) => a + b, 0);
            const splitCeiling = Math.min(
              maxSafeChunkTokens ?? Infinity,
              Math.floor(tokenBudget * 1.05),
            );
            let bestSplit = -1;
            let bestDiff = Infinity;
            let leftSum = 0;

            for (let split = 1; split < combined.length; split++) {
              leftSum += msgToks[split - 1]!;
              const rightSum = totalCombined - leftSum;
              if (split < 2 || combined.length - split < 2) continue;
              if (leftSum <= splitCeiling && rightSum <= splitCeiling) {
                const diff = Math.abs(leftSum - rightSum);
                if (diff < bestDiff) {
                  bestDiff = diff;
                  bestSplit = split;
                }
              }
            }

            if (bestSplit > 0) {
              chunks[prevIdx] = combined.slice(0, bestSplit);
              chunks[tailIdx] = combined.slice(bestSplit);
            }
          }
        }
      }
    }

    return chunks;
  }
}

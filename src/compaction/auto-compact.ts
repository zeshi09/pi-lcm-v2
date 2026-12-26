/**
 * Built-in AutoCompactController for clean boundary triggers (turn_end & agent_before_settle).
 *
 * Guarantees:
 * - Threshold = min(autoCompactTokens, optional % of contextWindow, contextWindow - reserveTokens)
 *   computed strictly from ctx.getContextUsage() (safe on virtual router models where contextWindow=0).
 * - Feasibility floor prevents impossible thresholds on tiny context windows (e.g. 16K/32K).
 * - Uses Pi's exported findCutPoint() + strict 3-check validator on firstKeptEntryId so boundary
 *   CompactionEntryDraft can NEVER drop history, orphan a toolResult, or resurrect compacted entries.
 * - Token hysteresis prevents infinite compaction loops on heavy multi-tool turns.
 * - Non-reentrant lock prevents concurrent compactions.
 */

import type {
  BoundaryResult,
  CompactionEntryDraft,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { HostCompactionSettings, LcmConfig } from "../config.js";
import type { LcmStore } from "../db/store.js";
import { findCutPoint } from "../host.js";
import {
  estimateTokens,
  extractSearchableText,
  sessionEntryToStorableMessage,
  uuid,
} from "../utils.js";
import type { CompactionDeps, CompactionEngine } from "./engine.js";

export interface ThresholdParams {
  contextWindow: number;
  reserveTokens: number;
  autoCompactTokens: number;
  autoCompactPercent?: number;
  keepRecentTokens?: number;
  maxSummaryTokens?: number;
  systemPromptTokens?: number;
}

export interface ThresholdEvaluation {
  threshold: number | null;
  reason?: string;
}

/**
 * Compute effective auto-compaction threshold:
 * min(contextWindow - reserveTokens, autoCompactTokens?, floor(contextWindow * pct / 100)?)
 * Returns null if contextWindow <= 0 or threshold is infeasible for this window.
 */
export function computeEffectiveThreshold(params: ThresholdParams): ThresholdEvaluation {
  if (!Number.isFinite(params.contextWindow) || params.contextWindow <= 0) {
    return { threshold: null, reason: "unknown_context_window" };
  }

  const windowCeiling = params.contextWindow - Math.max(0, params.reserveTokens);
  if (windowCeiling <= 0) {
    return { threshold: null, reason: "reserve_exceeds_window" };
  }

  const candidates: number[] = [windowCeiling];
  if (params.autoCompactTokens > 0) {
    candidates.push(params.autoCompactTokens);
  }
  if (
    params.autoCompactPercent !== undefined &&
    params.autoCompactPercent > 0 &&
    params.autoCompactPercent < 100
  ) {
    candidates.push(Math.floor(params.contextWindow * (params.autoCompactPercent / 100)));
  }

  const rawThreshold = Math.min(...candidates);

  // Feasibility floor: threshold must exceed kept tail + summary + system prompt
  if (params.keepRecentTokens !== undefined && params.maxSummaryTokens !== undefined) {
    const minFootprint =
      params.keepRecentTokens +
      params.maxSummaryTokens +
      (params.systemPromptTokens ?? 0) +
      4096;

    if (rawThreshold <= minFootprint) {
      const adjusted = minFootprint + 8192;
      if (adjusted >= windowCeiling) {
        return { threshold: null, reason: "threshold_below_min_footprint" };
      }
      return { threshold: adjusted, reason: "clamped_to_feasible_floor" };
    }
  }

  return { threshold: rawThreshold };
}

export interface ValidatedCut {
  firstKeptEntryId: string;
  firstKeptIndex: number;
  entryIdsBeforeCut: string[];
  isSplitTurn: boolean;
  currentTaskPrompt?: string;
}

/**
 * Check whether `branchEntries[idx]` is a safe `firstKeptEntryId`.
 * Real Pi `findCutPoint` may slide `cutIndex` backward across context-invisible metadata
 * entries (`model_change`, `thinking_level_change`, `custom`, `label`, `session_info`),
 * and Pi's `buildContextEntries` strips `role === "system"` transcript checkpoints after
 * `firstKeptEntryId`. Any metadata or system checkpoint entry is therefore valid ONLY if
 * the FIRST context-visible entry at or after `idx` is NOT an orphaned `toolResult`.
 */
function isCutIndexSafe(branchEntries: SessionEntry[], idx: number): boolean {
  const entry = branchEntries[idx];
  if (!entry || entry.type === "compaction") return false;

  if (entry.type === "message" && entry.message) {
    if (entry.message.role === "toolResult") return false;
    if (entry.message.role !== "system" && entry.message.role !== "compactionSummary") {
      return true;
    }
  } else if (entry.type === "custom_message" || entry.type === "branch_summary") {
    return true;
  }

  // Context-invisible metadata or system checkpoint entry:
  // verify first genuinely visible entry at/after idx is not toolResult
  for (let i = idx + 1; i < branchEntries.length; i++) {
    const next = branchEntries[i]!;
    if (next.type === "compaction") return false;
    if (next.type === "custom_message" || next.type === "branch_summary") return true;
    if (next.type === "message" && next.message) {
      if (next.message.role === "system" || next.message.role === "compactionSummary") {
        continue;
      }
      return next.message.role !== "toolResult";
    }
  }
  return false;
}

/**
 * Unwrap guided goal-drafting wrappers (`[GOAL CONFIRMATION focus=goal|sisyphus]`) injected by `/goal`
 * so mid-execution compactions receive only the clean `<goal_topic>` instead of drafting-only
 * prohibitions ("Do NOT start substantive work yet... create_goal and the other goal tools are blocked").
 */
function normalizeCurrentTaskText(rawText: string): string | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("[GOAL CONFIRMATION")) {
    const match = trimmed.match(/<goal_topic>([\s\S]*?)<\/goal_topic>/i);
    if (!match) return undefined;
    const topic = match[1]!.trim();
    if (!topic || topic.startsWith("(no topic provided")) {
      return undefined;
    }
    return topic;
  }

  return trimmed;
}

/**
 * Find the latest non-empty user message on the active branch and return it ONLY if
 * it was cut off strictly before `cutIdx`.
 * - Survives 2nd+ compactions of a single long turn (when the active user prompt is far before `cutIdx`).
 * - Returns `undefined` whenever the latest user prompt is already kept verbatim in the tail (`>= cutIdx`),
 *   preventing an older completed prompt from resurfacing as `### Current Task`.
 */
export function findCurrentTaskPrompt(
  branchEntries: SessionEntry[],
  cutIdx: number,
): string | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type === "message" && entry.message?.role === "user") {
      const raw = extractSearchableText(entry.message).trim();
      if (!raw) continue;
      if (i >= cutIdx) return undefined;
      return normalizeCurrentTaskText(raw);
    }
  }
  return undefined;
}

/**
 * Import any external Pi compaction summary (or inherited LCM compaction summary on a forked
 * session whose new conversation DAG is empty) into the DAG with its chronological seq range,
 * so installing LCM, recovering from fallback, or forking a session never loses prior history.
 */
export function ensureExternalCompactionImported(
  store: LcmStore,
  conversationId: string,
  branchEntries: SessionEntry[],
): void {
  const activeBranchEntryIds = new Set(branchEntries.map((e) => e.id).filter(Boolean));

  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type === "compaction") {
      const summaryText = typeof entry.summary === "string" ? entry.summary.trim() : "";
      if (!summaryText || !entry.id) break;

      const isLcm = Boolean((entry.details as any)?.lcm);
      const shouldImport =
        !isLcm ||
        store.getActiveFrontierSummaries(conversationId, activeBranchEntryIds).length === 0;

      if (shouldImport) {
        // Compute chronological coveredRange from entries between any prior compaction and this compaction's cut
        let prevBoundIdx = 0;
        for (let j = i - 1; j >= 0; j--) {
          const prev = branchEntries[j]!;
          if (prev.type === "compaction") {
            const prevKeptIdx = prev.firstKeptEntryId
              ? branchEntries.findIndex((e) => e.id === prev.firstKeptEntryId)
              : -1;
            prevBoundIdx = prevKeptIdx >= 0 ? prevKeptIdx : j + 1;
            break;
          }
        }
        const cutIdx = entry.firstKeptEntryId
          ? branchEntries.findIndex((e) => e.id === entry.firstKeptEntryId)
          : -1;
        const endBoundIdx = cutIdx >= prevBoundIdx ? cutIdx : i;
        const coveredEntryIds = collectMessageEntryIds(branchEntries, prevBoundIdx, endBoundIdx);
        const coveredRange = store.getSeqRangeForEntryIds(conversationId, coveredEntryIds);

        store.importExternalCompactionSummary(conversationId, entry.id, summaryText, coveredRange);
      }
      break;
    }
  }
}

/**
 * Find the active compaction boundary on `branchEntries` and compute a strictly validated
 * `firstKeptEntryId` using Pi's `findCutPoint`.
 */
export function resolveValidatedCutPoint(
  branchEntries: SessionEntry[],
  keepRecentTokens: number,
): ValidatedCut | null {
  if (branchEntries.length === 0) return null;

  // Never compact if branch already ends with a compaction entry
  if (branchEntries[branchEntries.length - 1]?.type === "compaction") {
    return null;
  }

  // Locate latest compaction entry and its kept boundary index
  let prevCompactionIndex = -1;
  let prevKeptIndex = -1;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type === "compaction") {
      prevCompactionIndex = i;
      if (entry.firstKeptEntryId) {
        prevKeptIndex = branchEntries.findIndex((e) => e.id === entry.firstKeptEntryId);
      }
      break;
    }
  }

  // Start scanning from previous compaction's kept boundary (matching Pi's prepareCompaction)
  const scanStart =
    prevCompactionIndex >= 0
      ? prevKeptIndex >= 0
        ? prevKeptIndex
        : prevCompactionIndex + 1
      : 0;

  if (scanStart >= branchEntries.length) return null;

  const cut = findCutPoint(branchEntries, scanStart, branchEntries.length, keepRecentTokens);
  const candidateIdx = cut.firstKeptEntryIndex;
  const candidate = branchEntries[candidateIdx];

  // Strict 3-check validator (protects against Pi's unchecked _applyBoundaryDrafts)
  if (!validateFirstKeptEntryId(branchEntries, candidate?.id, prevKeptIndex, prevCompactionIndex)) {
    return null;
  }

  const entryIdsBeforeCut = collectMessageEntryIds(branchEntries, scanStart, candidateIdx);
  if (entryIdsBeforeCut.length === 0) return null;

  const currentTaskPrompt = findCurrentTaskPrompt(branchEntries, candidateIdx);

  return {
    firstKeptEntryId: candidate!.id,
    firstKeptIndex: candidateIdx,
    entryIdsBeforeCut,
    isSplitTurn: cut.isSplitTurn || currentTaskPrompt !== undefined,
    currentTaskPrompt,
  };
}

/**
 * Strict 3-check validator for `firstKeptEntryId`:
 * 1. Exists on the active branch.
 * 2. Is a safe cut point (never `toolResult`, never `compaction`, metadata allowed if next visible != toolResult).
 * 3. Strictly moves forward past the previous compaction's kept boundary.
 */
export function validateFirstKeptEntryId(
  branchEntries: SessionEntry[],
  firstKeptEntryId: string | null | undefined,
  prevKeptIndex: number,
  prevCompactionIndex: number = -1,
): boolean {
  if (!firstKeptEntryId) return false;

  const idx = branchEntries.findIndex((e) => e.id === firstKeptEntryId);
  if (idx < 0) return false;

  if (!isCutIndexSafe(branchEntries, idx)) return false;

  const minAllowedIndex = prevKeptIndex >= 0 ? prevKeptIndex : prevCompactionIndex;
  if (minAllowedIndex >= 0 && idx <= minAllowedIndex) {
    return false;
  }

  return true;
}

/**
 * When a leaf chunk fails mid-pass, clamp `firstKeptEntryId` backward to the nearest
 * valid cut point at or before `failedEntryId` so failed messages stay verbatim in context.
 */
export function clampCutPointBeforeFailedEntry(
  branchEntries: SessionEntry[],
  failedEntryId: string | null | undefined,
  prevKeptIndex: number,
  prevCompactionIndex: number = -1,
): string | null {
  if (!failedEntryId) return null;
  const failedIdx = branchEntries.findIndex((e) => e.id === failedEntryId);
  if (failedIdx < 0) return null;

  for (let i = failedIdx; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (validateFirstKeptEntryId(branchEntries, entry.id, prevKeptIndex, prevCompactionIndex)) {
      return entry.id;
    }
  }
  return null;
}

export function collectMessageEntryIds(
  branchEntries: SessionEntry[],
  fromIndex: number,
  toIndexExclusive: number,
): string[] {
  const ids: string[] = [];
  for (let i = fromIndex; i < toIndexExclusive; i++) {
    const entry = branchEntries[i]!;
    if (entry.id && sessionEntryToStorableMessage(entry) !== null) {
      ids.push(entry.id);
    }
  }
  return ids;
}

function estimateKeptEntriesTokens(branchEntries: SessionEntry[], fromIndex: number): number {
  let tokens = 0;
  for (let i = fromIndex; i < branchEntries.length; i++) {
    const msg = sessionEntryToStorableMessage(branchEntries[i]!);
    if (msg) {
      tokens += estimateTokens(extractSearchableText(msg));
    }
  }
  return tokens;
}

const FAILURE_COOLDOWN_MS = 60_000;

export class AutoCompactController {
  private inFlight = false;
  private lastAttemptLeafId: string | null = null;
  private lastAttemptMaxSeq = -1;
  private lastSubmittedRunId: string | null = null;
  private nextTriggerFloor: number | null = null;
  private warnedInfeasible = false;
  private failureCooldownUntil = 0;

  reset(): void {
    this.inFlight = false;
    this.lastAttemptLeafId = null;
    this.lastAttemptMaxSeq = -1;
    this.lastSubmittedRunId = null;
    this.nextTriggerFloor = null;
    this.warnedInfeasible = false;
    this.failureCooldownUntil = 0;
  }

  get isInFlight(): boolean {
    return this.inFlight;
  }

  /** Record external/manual compaction so hysteresis & watermarks stay in sync. */
  notifyCompactionCompleted(leafId: string | null, maxSeq: number): void {
    this.lastAttemptLeafId = leafId;
    this.lastAttemptMaxSeq = maxSeq;
    this.nextTriggerFloor = null;
    this.lastSubmittedRunId = null;
  }

  /**
   * Evaluate threshold and, if exceeded on a clean boundary (`turn_end` or `agent_before_settle`),
   * run DAG compaction and return a validated `BoundaryResult` with `CompactionEntryDraft`.
   */
  async maybeCompactOnBoundary(params: {
    event: { outcome?: string; entries?: SessionBoundaryDraft[] };
    ctx: ExtensionContext;
    store: LcmStore;
    conversationId: string;
    config: LcmConfig;
    hostCompaction: HostCompactionSettings;
    engine: CompactionEngine;
    deps: CompactionDeps;
    onAfterCompact?: () => void;
  }): Promise<BoundaryResult | undefined> {
    const { event, ctx, store, conversationId, config, hostCompaction, engine, deps } = params;

    if (!config.autoCompactEnabled) return undefined;
    // Respect host compaction.enabled=false unless user explicitly forced LCM_AUTO_COMPACT=true
    if (!hostCompaction.enabled && process.env.LCM_AUTO_COMPACT === undefined) {
      return undefined;
    }

    // Only trigger on clean completed outcomes
    if (event.outcome && event.outcome !== "completed") return undefined;

    // Require actionable boundary entries array
    if (!Array.isArray(event.entries)) return undefined;

    // Avoid duplicating if another handler already proposed a compaction draft on this boundary
    if (event.entries.some((draft) => draft?.type === "compaction")) return undefined;

    // Non-reentrancy & failure cooldown guard
    if (this.inFlight) return undefined;
    if (this.failureCooldownUntil > Date.now()) return undefined;

    const usage = ctx.getContextUsage?.();
    if (!usage || usage.tokens == null || usage.contextWindow <= 0) {
      return undefined;
    }

    const sysPromptTokens = ctx.getSystemPrompt ? estimateTokens(ctx.getSystemPrompt()) : 0;
    const evalResult = computeEffectiveThreshold({
      contextWindow: usage.contextWindow,
      reserveTokens: hostCompaction.reserveTokens,
      autoCompactTokens: config.autoCompactTokens,
      autoCompactPercent: config.autoCompactPercent,
      keepRecentTokens: hostCompaction.keepRecentTokens,
      maxSummaryTokens: config.maxSummaryTokens,
      systemPromptTokens: sysPromptTokens,
    });

    if (evalResult.threshold === null) {
      if (config.debugMode && !this.warnedInfeasible) {
        this.warnedInfeasible = true;
        ctx.ui.notify(
          `LCM: Auto-compact skipped (${evalResult.reason}, window=${usage.contextWindow})`,
          "info",
        );
      }
      return undefined;
    }

    const effectiveThreshold = evalResult.threshold;

    // Verify whether our previous boundary draft actually landed on the branch
    const branchEntries = ctx.sessionManager.getBranch();
    if (this.lastSubmittedRunId) {
      const landed = branchEntries.some(
        (e) => e.type === "compaction" && (e.details as any)?.lcm?.runId === this.lastSubmittedRunId,
      );
      if (!landed) {
        // Previous boundary draft was dropped by another handler; clear stale hysteresis floor
        this.nextTriggerFloor = null;
      }
      this.lastSubmittedRunId = null;
    }

    // Check threshold + hysteresis floor
    const requiredTokens =
      this.nextTriggerFloor !== null
        ? Math.max(effectiveThreshold, this.nextTriggerFloor)
        : effectiveThreshold;

    if (usage.tokens < requiredTokens) {
      return undefined;
    }

    // Sync active branch entries (message, custom_message, branch_summary) and import any non-LCM Pi summary
    store.syncBranchEntries(conversationId, branchEntries);
    ensureExternalCompactionImported(store, conversationId, branchEntries);

    const activeBranchEntryIds = new Set(branchEntries.map((e) => e.id).filter(Boolean));
    const currentLeafId = ctx.sessionManager.getLeafId?.() ?? branchEntries[branchEntries.length - 1]?.id ?? null;
    const currentMaxSeq = store.getMaxMessageSeq(conversationId);

    // Never re-attempt on the exact same leaf
    if (currentLeafId && currentLeafId === this.lastAttemptLeafId) {
      return undefined;
    }

    // Resolve and strictly validate cut point
    const cut = resolveValidatedCutPoint(branchEntries, hostCompaction.keepRecentTokens);
    if (!cut) {
      this.lastAttemptLeafId = currentLeafId;
      this.lastAttemptMaxSeq = currentMaxSeq;
      return undefined;
    }

    this.inFlight = true;
    ctx.ui.setStatus("lcm", "LCM: compacting...");

    try {
      const result = await engine.compact(conversationId, deps, ctx.signal, {
        targetEntryIds: cut.entryIdsBeforeCut,
        contextWindow: usage.contextWindow,
        currentTaskPrompt: cut.currentTaskPrompt,
        activeBranchEntryIds,
      });

      this.lastAttemptLeafId = currentLeafId;
      this.lastAttemptMaxSeq = currentMaxSeq;

      if (!result || ctx.signal?.aborted) {
        if (!ctx.signal?.aborted && engine.getLastOutcome(conversationId) === "failed") {
          this.failureCooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
        }
        return undefined;
      }

      // Compute final firstKeptEntryId (clamping back if a chunk failed mid-pass)
      let prevCompactionIndex = -1;
      let prevKeptIndex = -1;
      for (let i = branchEntries.length - 1; i >= 0; i--) {
        const entry = branchEntries[i]!;
        if (entry.type === "compaction") {
          prevCompactionIndex = i;
          const prevId = entry.firstKeptEntryId;
          if (prevId) prevKeptIndex = branchEntries.findIndex((e) => e.id === prevId);
          break;
        }
      }

      let finalFirstKeptId: string | null = cut.firstKeptEntryId;
      if (result.chunksFailed > 0 && result.firstUncompactedEntryId) {
        finalFirstKeptId = clampCutPointBeforeFailedEntry(
          branchEntries,
          result.firstUncompactedEntryId,
          prevKeptIndex,
          prevCompactionIndex,
        );
      }

      if (!validateFirstKeptEntryId(branchEntries, finalFirstKeptId, prevKeptIndex, prevCompactionIndex)) {
        return undefined;
      }

      const finalKeptIdx = branchEntries.findIndex((e) => e.id === finalFirstKeptId);
      const estimatedTokensAfter =
        sysPromptTokens +
        estimateTokens(result.summary) +
        estimateKeptEntriesTokens(branchEntries, finalKeptIdx);

      // Token hysteresis: if post-compaction footprint is still >= 85% of threshold,
      // require meaningful growth before triggering another auto-compaction.
      if (estimatedTokensAfter >= Math.floor(effectiveThreshold * 0.85)) {
        this.nextTriggerFloor =
          estimatedTokensAfter + Math.max(16000, Math.floor(effectiveThreshold * 0.15));
      } else {
        this.nextTriggerFloor = null;
      }

      const runId = uuid();
      this.lastSubmittedRunId = runId;

      const draft: CompactionEntryDraft = {
        type: "compaction",
        summary: result.summary,
        firstKeptEntryId: finalFirstKeptId!,
        ...(result.usage ? { usage: result.usage } : {}),
        details: {
          lcm: {
            v: 2,
            runId,
            threshold: effectiveThreshold,
            stats: store.getStats(conversationId),
          },
        },
      };

      this.failureCooldownUntil = 0;
      params.onAfterCompact?.();

      return {
        entries: [...event.entries, draft],
      };
    } catch (err: any) {
      this.lastAttemptLeafId = currentLeafId;
      this.lastAttemptMaxSeq = currentMaxSeq;
      if (!ctx.signal?.aborted) {
        this.failureCooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
        console.error("[LCM] Auto-compaction failed:", err?.message ?? err);
        ctx.ui.notify(`LCM auto-compaction failed: ${err?.message ?? err}`, "warning");
      }
      return undefined;
    } finally {
      this.inFlight = false;
    }
  }
}

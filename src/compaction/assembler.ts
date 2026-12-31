/**
 * Assemble a token-budgeted compaction summary from the active DAG frontier.
 *
 * Key guarantees:
 * 1. Full history coverage: uses the active unconsumed frontier across ALL depths
 *    (sorted chronologically by seq) instead of only the latest node per depth.
 * 2. Reserved Drill-Down budget: computes and reserves the token budget for
 *    `### Summary IDs for Drill-Down` FIRST (node ID + depth + seq range + short topic)
 *    so it is NEVER truncated to empty.
 * 3. Proportional narrative allocation: when multiple frontier nodes exceed the
 *    narrative budget, each node receives a fair slice with an explicit lcm_expand(id)
 *    pointer rather than dropping earlier nodes completely.
 * 4. Optional `### Current Task` section on split-turn mid-run compactions.
 */

import type { LcmStore, MessageRange, Summary } from "../db/store.js";
import { estimateTokens, sliceStartSafe } from "../utils.js";

export interface AssembleOptions {
  /** Verbatim user prompt for the active split turn (if cut landed mid-turn). */
  currentTaskPrompt?: string;
  /** Active branch entry IDs so summaries from abandoned /tree branches are excluded. */
  activeBranchEntryIds?: Set<string>;
}

interface FrontierNode {
  summary: Summary;
  range: MessageRange | null;
}

export function extractShortTopic(text: string, maxChars: number = 80): string {
  const cleaned = text
    .replace(/^#+\s*/gm, "")
    .replace(/[`*_]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "(empty summary)";
  if (cleaned.length <= maxChars) return cleaned;

  const sliced = sliceStartSafe(cleaned, maxChars - 3);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.trimEnd()}...`;
}

function formatRangeLabel(range: MessageRange | null): string {
  if (!range) return "seq ?";
  return range.from === range.to ? `seq ${range.from}` : `seq ${range.from}-${range.to}`;
}

function truncateTaskToTokens(text: string, tokenBudget: number): string {
  const cleaned = text.trim();
  if (estimateTokens(cleaned) <= tokenBudget) return cleaned;

  const ellipsis = "...";
  const availTokens = Math.max(10, tokenBudget - estimateTokens(ellipsis));
  const ratio = cleaned.length / Math.max(1, estimateTokens(cleaned));
  let maxChars = Math.max(24, Math.floor(availTokens * ratio));
  let trimmed = sliceStartSafe(cleaned, maxChars);

  while (estimateTokens(trimmed) > availTokens && maxChars > 16) {
    maxChars = Math.floor(maxChars * 0.85);
    trimmed = sliceStartSafe(cleaned, maxChars);
  }

  const minBoundary = Math.floor(trimmed.length * 0.6);
  const lastNewline = trimmed.lastIndexOf("\n");
  const lastSpace = trimmed.lastIndexOf(" ");
  const boundary = Math.max(lastNewline, lastSpace);
  if (boundary >= minBoundary) {
    trimmed = trimmed.slice(0, boundary).trimEnd();
  }

  return `${trimmed}${ellipsis}`;
}
function formatDrillDownLine(node: FrontierNode): string {
  const topic = extractShortTopic(node.summary.text, 80);
  return `- ${node.summary.id} [D${node.summary.depth} | ${formatRangeLabel(node.range)}]: ${topic}`;
}

function truncateProseToTokens(text: string, tokenBudget: number, summaryId: string): string {
  const suffix = `\n... [truncated; call lcm_expand("${summaryId}") for full detail]`;
  const suffixTokens = estimateTokens(suffix);
  const availTokens = Math.max(12, tokenBudget - suffixTokens);

  if (estimateTokens(text) <= tokenBudget) return text;

  // Approximate char budget conservatively (handle non-ASCII safely)
  const ratio = text.length / Math.max(1, estimateTokens(text));
  let maxChars = Math.max(40, Math.floor(availTokens * ratio));
  let trimmed = sliceStartSafe(text, maxChars);

  while (estimateTokens(trimmed) > availTokens && maxChars > 24) {
    maxChars = Math.floor(maxChars * 0.85);
    trimmed = sliceStartSafe(text, maxChars);
  }

  // Prefer snapping to sentence or newline boundary
  const minBoundary = Math.floor(trimmed.length * 0.55);
  const lastNewline = trimmed.lastIndexOf("\n");
  const lastPeriod = trimmed.lastIndexOf(". ");
  const boundary = Math.max(lastNewline, lastPeriod >= 0 ? lastPeriod + 1 : -1);
  if (boundary >= minBoundary) {
    trimmed = trimmed.slice(0, boundary).trimEnd();
  }

  return `${trimmed}${suffix}`;
}

export function assembleSummary(
  store: LcmStore,
  conversationId: string,
  maxTokens: number,
  opts?: AssembleOptions,
): string {
  const stats = store.getStats(conversationId);
  const frontierSummaries = store.getActiveFrontierSummaries(
    conversationId,
    opts?.activeBranchEntryIds,
  );

  if (frontierSummaries.length === 0) {
    return (
      `## Conversation History (Lossless Context Management)\n` +
      `${stats.messages} messages stored | 0 summaries\n\n` +
      `No summaries generated yet.`
    );
  }

  const frontier: FrontierNode[] = frontierSummaries.map((summary) => ({
    summary,
    range: store.getSummaryMessageRange(summary.id, summary),
  }));

  // Build ordered lists for Drill-Down:
  // - Primary (guaranteed in Phase 1): active frontier nodes (newest first)
  // - Secondary (optional in Phase 4 when narrative has spare budget): top consumed nodes (D1+ first), capped
  const frontierIds = new Set(frontier.map((f) => f.summary.id));
  const frontierDrillDown: FrontierNode[] = [...frontier].reverse();
  const extraSummaries = store
    .getAllSummaries(conversationId, 100)
    .filter(
      (s) =>
        !frontierIds.has(s.id) &&
        (!opts?.activeBranchEntryIds || store.isSummaryOnActiveBranch(s, opts.activeBranchEntryIds)),
    )
    .map((summary) => ({
      summary,
      range: store.getSummaryMessageRange(summary.id, summary),
    }));

  const headerLines = [
    "## Conversation History (Lossless Context Management)",
    `${stats.messages} messages stored | ${stats.summaries} summaries | DAG depth ${stats.maxDepth}`,
    "",
  ];
  const headerText = headerLines.join("\n");
  const headerTokens = estimateTokens(headerText);

  const safeMaxTokens = Math.max(headerTokens + 60, maxTokens);
  const remainingAfterHeader = Math.max(40, safeMaxTokens - headerTokens);

  // ── Phase 1: Reserve guaranteed token budget ONLY for active frontier Drill-Down IDs ──
  const drillDownHeader = "### Summary IDs for Drill-Down";
  const drillDownHeaderTokens = estimateTokens(drillDownHeader) + 4;
  const firstLine = formatDrillDownLine(frontierDrillDown[0]!);
  const minDrillDownNeeded = drillDownHeaderTokens + estimateTokens(firstLine) + 4;

  const targetReserve = Math.min(
    Math.floor(remainingAfterHeader * 0.4),
    Math.max(minDrillDownNeeded, Math.floor(remainingAfterHeader * 0.25)),
  );
  const guaranteedDrillDownBudget = Math.min(
    remainingAfterHeader,
    Math.max(minDrillDownNeeded, targetReserve),
  );

  // Select guaranteed active-frontier drill-down lines upfront so consumed nodes never steal narrative budget
  const drillDownLines: string[] = [drillDownHeader];
  let drillDownTokensUsed = drillDownHeaderTokens;
  let nextFrontierIdx = 0;

  while (nextFrontierIdx < frontierDrillDown.length) {
    const line = formatDrillDownLine(frontierDrillDown[nextFrontierIdx]!);
    const lineTokens = estimateTokens(line) + 1;
    // Always include at least the very first node even under extreme tiny maxTokens
    if (nextFrontierIdx > 0 && drillDownTokensUsed + lineTokens > guaranteedDrillDownBudget) {
      break;
    }
    drillDownLines.push(line);
    drillDownTokensUsed += lineTokens;
    nextFrontierIdx++;
  }

  let remainingNarrativeBudget = Math.max(0, safeMaxTokens - headerTokens - drillDownTokensUsed);

  // ── Phase 2: Optional Current Task (for mid-turn split compactions) ──
  const bodyParts: string[] = [];
  if (opts?.currentTaskPrompt && opts.currentTaskPrompt.trim().length > 0 && remainingNarrativeBudget > 80) {
    const taskBudget = Math.min(600, Math.floor(remainingNarrativeBudget * 0.2));
    const taskHeader = "### Current Task";
    const headerCost = estimateTokens(`${taskHeader}\n\n`);
    const taskBody = truncateTaskToTokens(
      opts.currentTaskPrompt,
      Math.max(20, taskBudget - headerCost),
    );
    const taskBlock = `${taskHeader}\n${taskBody}\n`;
    const taskTokens = estimateTokens(taskBlock);
    if (taskTokens <= remainingNarrativeBudget) {
      bodyParts.push(taskBlock);
      remainingNarrativeBudget -= taskTokens;
    }
  }

  // ── Phase 3: Active DAG Frontier Narrative (no gaps, no duplicates) ──
  const highLevelNodes = frontier.filter((n) => n.summary.depth >= 1);
  const recentLeafNodes = frontier.filter((n) => n.summary.depth === 0);

  const orderedSections: Array<{ title: string; nodes: FrontierNode[] }> = [];
  if (highLevelNodes.length > 0) {
    orderedSections.push({ title: "### High-Level Summary", nodes: highLevelNodes });
  }
  if (recentLeafNodes.length > 0) {
    orderedSections.push({
      title: highLevelNodes.length > 0 ? "### Recent Activity" : "### Conversation Summary",
      nodes: recentLeafNodes,
    });
  }

  const totalFrontierNodes = highLevelNodes.length + recentLeafNodes.length;
  const totalFrontierTokens = frontier.reduce(
    (sum, n) => sum + estimateTokens(n.summary.text) + 16,
    0,
  );
  const sectionHeaderOverhead = orderedSections.length * 10;

  if (remainingNarrativeBudget > sectionHeaderOverhead + 24 && totalFrontierNodes > 0) {
    const usableNarrative = remainingNarrativeBudget - sectionHeaderOverhead;
    const fitsAll = totalFrontierTokens <= usableNarrative;

    // Assign weights: newer frontier nodes get slightly higher share when truncating
    const weights = frontier.map((_, i) => 1 + (i / Math.max(1, frontier.length)) * 0.5);
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    const budgetById = new Map<string, number>();

    if (!fitsAll) {
      frontier.forEach((node, i) => {
        const share = Math.max(40, Math.floor((usableNarrative * weights[i]!) / totalWeight));
        budgetById.set(node.summary.id, share);
      });
    }

    for (const section of orderedSections) {
      const sectionLines: string[] = [section.title];
      let addedAny = false;

      for (const node of section.nodes) {
        if (remainingNarrativeBudget <= 24) break;

        const label = `**[D${node.summary.depth} | ${formatRangeLabel(node.range)} | ${node.summary.id.slice(0, 8)}]**`;
        const rawBlock = `${label}\n${node.summary.text}\n`;
        const rawTokens = estimateTokens(rawBlock);

        const nodeAllowance = fitsAll
          ? remainingNarrativeBudget
          : Math.min(remainingNarrativeBudget, budgetById.get(node.summary.id) ?? 60);

        if (rawTokens <= nodeAllowance) {
          sectionLines.push(rawBlock);
          remainingNarrativeBudget -= rawTokens;
          addedAny = true;
        } else if (nodeAllowance >= 36) {
          const labelTokens = estimateTokens(label) + 4;
          const truncatedBody = truncateProseToTokens(
            node.summary.text,
            Math.max(24, nodeAllowance - labelTokens),
            node.summary.id,
          );
          const block = `${label}\n${truncatedBody}\n`;
          sectionLines.push(block);
          remainingNarrativeBudget = Math.max(0, remainingNarrativeBudget - estimateTokens(block));
          addedAny = true;
        }
      }

      if (addedAny) {
        bodyParts.push(sectionLines.join("\n"));
      }
    }
  }

  // ── Phase 4: Donate leftover narrative budget back to Drill-Down IDs ──
  // 4a. Finish any remaining active-frontier nodes that exceeded Phase 1 reserve
  if (remainingNarrativeBudget > 16 && nextFrontierIdx < frontierDrillDown.length) {
    while (nextFrontierIdx < frontierDrillDown.length) {
      const line = formatDrillDownLine(frontierDrillDown[nextFrontierIdx]!);
      const lineTokens = estimateTokens(line) + 1;
      if (lineTokens > remainingNarrativeBudget) break;
      drillDownLines.push(line);
      remainingNarrativeBudget -= lineTokens;
      nextFrontierIdx++;
    }
  }

  // 4b. Optionally include up to a bounded cap of top consumed nodes (D1+ first) when spare budget remains
  const MAX_EXTRA_DRILLDOWN_LINES = 8;
  const MAX_EXTRA_DRILLDOWN_TOKENS = 350;
  if (remainingNarrativeBudget > 16 && extraSummaries.length > 0) {
    let extraLinesAdded = 0;
    let extraTokensAdded = 0;
    for (const node of extraSummaries) {
      if (extraLinesAdded >= MAX_EXTRA_DRILLDOWN_LINES) break;
      const line = formatDrillDownLine(node);
      const lineTokens = estimateTokens(line) + 1;
      if (
        lineTokens > remainingNarrativeBudget ||
        extraTokensAdded + lineTokens > MAX_EXTRA_DRILLDOWN_TOKENS
      ) {
        break;
      }
      drillDownLines.push(line);
      remainingNarrativeBudget -= lineTokens;
      extraTokensAdded += lineTokens;
      extraLinesAdded++;
    }
  }

  const finalParts = [headerText.trimEnd(), ""];
  if (bodyParts.length > 0) {
    finalParts.push(bodyParts.join("\n").trimEnd(), "");
  }
  finalParts.push(drillDownLines.join("\n"));

  return finalParts.join("\n");
}

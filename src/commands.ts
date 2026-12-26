/**
 * /lcm command: stats, tree visualization, manual compact trigger.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HostCompactionSettings, LcmConfig } from "./config.js";
import { computeEffectiveThreshold } from "./compaction/auto-compact.js";
import type { LcmStore } from "./db/store.js";

export interface CommandState {
  store: LcmStore | null;
  conversationId: string | null;
  config: LcmConfig;
  hostCompaction: HostCompactionSettings;
}

export function handleLcmCommand(
  state: CommandState,
  args: string | undefined,
  ctx: ExtensionContext,
): void {
  const subcommand = args?.trim().split(/\s+/)[0] || "help";

  switch (subcommand) {
    case "stats":
      return showStats(state, ctx);
    case "tree":
      return showTree(state, ctx);
    case "compact":
      return triggerCompact(state, ctx);
    case "help":
    default:
      ctx.ui.notify(
        "LCM commands: /lcm stats | /lcm tree | /lcm compact | /lcm settings | /lcm help",
        "info",
      );
  }
}

function showStats(state: CommandState, ctx: ExtensionContext): void {
  if (!state.store || !state.conversationId) {
    ctx.ui.notify("LCM not initialized for this session.", "warning");
    return;
  }

  const stats = state.store.getStats(state.conversationId);
  const sizeMb = (stats.dbSizeBytes / 1024 / 1024).toFixed(1);
  const usage = ctx.getContextUsage?.();

  let thresholdInfo = "auto-compact: off";
  if (state.config.autoCompactEnabled && usage && usage.contextWindow > 0) {
    const evaluated = computeEffectiveThreshold({
      contextWindow: usage.contextWindow,
      reserveTokens: state.hostCompaction.reserveTokens,
      autoCompactTokens: state.config.autoCompactTokens,
      autoCompactPercent: state.config.autoCompactPercent,
      keepRecentTokens: state.hostCompaction.keepRecentTokens,
      maxSummaryTokens: state.config.maxSummaryTokens,
    });
    const curTok = usage.tokens != null ? `${Math.round(usage.tokens / 1000)}K` : "?";
    const thrTok = evaluated.threshold != null ? `${Math.round(evaluated.threshold / 1000)}K` : "n/a";
    thresholdInfo = `ctx ${curTok}/${thrTok}`;
  }

  const modelRoute =
    state.config.compactionModels.length > 0
      ? state.config.compactionModels.map((m) => `${m.provider}/${m.id}`).join(",")
      : ctx.model
        ? `${ctx.model.provider}/${ctx.model.id} (session)`
        : "session";

  ctx.ui.notify(
    `LCM v2: ${stats.messages} msgs | ${stats.summaries} summaries | depth ${stats.maxDepth} | ` +
      `${sizeMb} MB | ${thresholdInfo} | summarizer: ${modelRoute}`,
    "info",
  );
}

function showTree(state: CommandState, ctx: ExtensionContext): void {
  if (!state.store || !state.conversationId) {
    ctx.ui.notify("LCM not initialized for this session.", "warning");
    return;
  }

  const branch = ctx.sessionManager?.getBranch?.();
  const activeBranchEntryIds =
    Array.isArray(branch) && branch.length > 0
      ? new Set(branch.map((e) => e.id).filter(Boolean))
      : undefined;

  const store = state.store;
  const rawSummaries = store.getAllSummaries(state.conversationId);
  const allSummaries = activeBranchEntryIds
    ? rawSummaries.filter((s) => store.isSummaryOnActiveBranch(s, activeBranchEntryIds))
    : rawSummaries;

  if (allSummaries.length === 0) {
    ctx.ui.notify("LCM: No summaries yet on the active branch", "info");
    return;
  }

  const lines: string[] = ["LCM Summary DAG:"];
  const maxDepth = allSummaries.reduce((max, s) => Math.max(max, s.depth), 0);

  for (let d = maxDepth; d >= 0; d--) {
    const atDepth = allSummaries.filter((s) => s.depth === d);
    const indent = "  ".repeat(maxDepth - d);
    for (const s of atDepth) {
      const preview = s.text.slice(0, 50).replace(/\n/g, " ");
      const sources = store.getSummarySources(s.id);
      const range = store.getSummaryMessageRange(s.id, s);
      const rangeStr = range ? `seq ${range.from}-${range.to}` : "seq ?";
      lines.push(
        `${indent}D${d} ${s.id.slice(0, 8)} [${rangeStr}] (${sources.length} src, ${s.token_estimate}tok) "${preview}..."`,
      );
    }
  }

  ctx.ui.notify(lines.join("\n"), "info");
}

function triggerCompact(state: CommandState, ctx: ExtensionContext): void {
  if (!state.store || !state.conversationId) {
    ctx.ui.notify("LCM not initialized for this session.", "warning");
    return;
  }

  ctx.compact({
    onComplete: () => {
      ctx.ui.notify("LCM: Compaction completed successfully.", "info");
    },
    onError: (error: Error) => {
      ctx.ui.notify(`LCM: Compaction failed: ${error.message}`, "error");
    },
  });
}

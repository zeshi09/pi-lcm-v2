/**
 * pi-lcm-v2: Lossless Context Management v2 extension for Pi.
 *
 * Based on pi-lcm (MIT License, Copyright (c) 2026 codexstar69).
 * Rebuilt for Node.js built-in node:sqlite + FTS5, privacy-first local/cloud summarization,
 * built-in boundary auto-compaction (turn_end + agent_before_settle), smart head+tail
 * toolResult serialization with msg_id, and active DAG frontier + guaranteed Drill-Down assembly.
 */

import type {
  AgentBeforeSettleEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionTreeEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { handleLcmCommand } from "./src/commands.js";
import {
  AutoCompactController,
  clampCutPointBeforeFailedEntry,
  collectMessageEntryIds,
  ensureExternalCompactionImported,
  findCurrentTaskPrompt,
  validateFirstKeptEntryId,
} from "./src/compaction/auto-compact.js";
import { CompactionEngine, type CompactionDeps } from "./src/compaction/engine.js";
import { callCompactionModel } from "./src/compaction/summarizer.js";
import {
  resolveConfig,
  resolveHostCompactionSettings,
  type LcmConfig,
} from "./src/config.js";
import { LCM_SYSTEM_PREAMBLE } from "./src/context.js";
import { DbConnectionManager } from "./src/db/connection.js";
import { runMigrations } from "./src/db/schema.js";
import { LcmStore } from "./src/db/store.js";
import { persistMessage } from "./src/persistor.js";
import { LcmSettingsPanel } from "./src/settings-panel.js";
import {
  hasProjectLcmSettings,
  loadSettings,
  saveSettings,
  type SettingsScope,
} from "./src/settings.js";
import { updateStatus } from "./src/status.js";
import { createLcmDescribeTool } from "./src/tools/lcm-describe.js";
import { createLcmExpandTool } from "./src/tools/lcm-expand.js";
import { createLcmGrepTool } from "./src/tools/lcm-grep.js";

export default function (pi: ExtensionAPI) {
  // Never call pi.getSettings() in the synchronous extension factory (host runtime not yet bound).
  let config: LcmConfig = resolveConfig();
  if (!config.enabled) return;

  // ── Per-instance session state ──────────────────────────────────
  const dbManager = new DbConnectionManager();
  let store: LcmStore | null = null;
  let engine: CompactionEngine | null = null;
  let conversationId: string | null = null;
  let settingsScope: SettingsScope = "global";
  let lastSyncedBranchLen = 0;
  let lastSyncedAnchorId: string | null = null;
  const autoCompact = new AutoCompactController();

  const getStore = () => store;
  const getConversationId = () => conversationId;

  function syncBranchIncremental(ctx: ExtensionContext): boolean {
    if (!store || !conversationId) return false;
    const branch = ctx.sessionManager.getBranch?.();
    if (!Array.isArray(branch) || branch.length === 0) return false;

    if (
      lastSyncedBranchLen > 0 &&
      branch.length >= lastSyncedBranchLen &&
      branch[lastSyncedBranchLen - 1]?.id === lastSyncedAnchorId
    ) {
      if (branch.length > lastSyncedBranchLen) {
        store.syncBranchEntries(conversationId, branch.slice(lastSyncedBranchLen));
      }
    } else {
      store.syncBranchEntries(conversationId, branch);
    }

    lastSyncedBranchLen = branch.length;
    lastSyncedAnchorId = branch[branch.length - 1]?.id ?? null;
    return true;
  }

  function safeGetHostSettings(): Record<string, any> | undefined {
    try {
      return pi.getSettings?.();
    } catch {
      return undefined;
    }
  }

  function reloadConfig(ctx: ExtensionContext, opts?: { preferFiles?: boolean }): LcmConfig {
    const projectTrusted = ctx.isProjectTrusted?.() ?? true;
    const hostSettings = opts?.preferFiles ? undefined : safeGetHostSettings();
    config = resolveConfig({
      hostSettings,
      cwd: ctx.cwd,
      projectTrusted,
      preferFiles: opts?.preferFiles,
    });
    if (store) {
      engine = new CompactionEngine(store, config);
    }
    return config;
  }

  function buildCompactionDeps(ctx: ExtensionContext): CompactionDeps {
    return {
      summarize: async (prompt: string, signal?: AbortSignal) => {
        const res = await callCompactionModel(ctx, config, prompt, signal);
        return { text: res.text, usage: res.usage };
      },
      notify: (message: string, type?: "info" | "warning" | "error") => {
        ctx.ui.notify(message, type ?? "info");
      },
    };
  }

  function initializeSession(ctx: ExtensionContext): void {
    const sessionId = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile?.() ?? null;
    const cwd = ctx.cwd;
    if (!sessionId || !cwd) return;

    const projectTrusted = ctx.isProjectTrusted?.() ?? true;
    reloadConfig(ctx);
    const loaded = loadSettings(cwd, projectTrusted);
    settingsScope = loaded.source === "project" ? "project" : "global";

    if (!config.enabled) {
      resetState();
      return;
    }

    const db = dbManager.open(config.dbDir, cwd);
    runMigrations(db);

    store = new LcmStore(db);
    engine = new CompactionEngine(store, config);

    const conv = store.getOrCreateConversation(sessionId, sessionFile, cwd);
    conversationId = conv.id;

    // Backfill any existing entries on resumed/forked sessions
    lastSyncedBranchLen = 0;
    lastSyncedAnchorId = null;
    syncBranchIncremental(ctx);

    autoCompact.reset();
    updateStatus(store, conversationId, ctx);

    if (config.debugMode) {
      const stats = store.getStats(conversationId);
      ctx.ui.notify(
        `LCM v2: Initialized (${stats.messages} msgs, ${stats.summaries} summaries, FTS5=${store.isFts5Available})`,
        "info",
      );
    }
  }

  function resetState(): void {
    dbManager.close();
    store = null;
    engine = null;
    conversationId = null;
    lastSyncedBranchLen = 0;
    lastSyncedAnchorId = null;
    autoCompact.reset();
  }

  async function openSettingsPanel(ctx: ExtensionContext): Promise<void> {
    const projectTrusted = ctx.isProjectTrusted?.() ?? true;
    const loaded = loadSettings(ctx.cwd, projectTrusted);
    const projectOverrideExists = hasProjectLcmSettings(ctx.cwd, projectTrusted);
    settingsScope = loaded.source === "project" && projectTrusted ? "project" : "global";

    const panel = new LcmSettingsPanel({
      config: { ...config },
      scope: settingsScope,
      cwd: ctx.cwd,
      projectTrusted,
      hasProjectSettings: projectOverrideExists,
      stats: store && conversationId ? store.getStats(conversationId) : null,
      save: (cfg: LcmConfig, scope: SettingsScope, cwd: string) => {
        try {
          saveSettings(
            {
              enabled: cfg.enabled,
              autoCompactEnabled: cfg.autoCompactEnabled,
              autoCompactTokens: cfg.autoCompactTokens,
              autoCompactPercent: cfg.autoCompactPercent,
              leafChunkTokens: cfg.leafChunkTokens,
              leafPassConcurrency: cfg.leafPassConcurrency,
              summarizerMaxTokens: cfg.summarizerMaxTokens,
              condensationThreshold: cfg.condensationThreshold,
              maxDepth: cfg.maxDepth,
              maxSummaryTokens: cfg.maxSummaryTokens,
              minMessagesForCompaction: cfg.minMessagesForCompaction,
              debugMode: cfg.debugMode,
            },
            scope,
            cwd,
            projectTrusted,
          );
          // Read directly from saved settings.json so changes apply immediately (pi.getSettings() is cached in memory)
          reloadConfig(ctx, { preferFiles: true });
          settingsScope = scope;
          if (scope === "global" && hasProjectLcmSettings(cwd, projectTrusted)) {
            ctx.ui.notify(
              "LCM v2: Saved to Global (note: .pi/settings.json overrides Global in this project)",
              "info",
            );
          } else {
            ctx.ui.notify("LCM v2: Settings saved", "info");
          }
        } catch (err: any) {
          ctx.ui.notify(`LCM v2: ${err?.message ?? err}`, "warning");
        }
      },
    });

    await ctx.ui.custom<void>(
      (_tui, _theme, _kb, done) => {
        panel.onClose = () => done(undefined);
        return panel;
      },
      {
        overlay: true,
        overlayOptions: {
          width: "62%",
          minWidth: 38,
          maxHeight: "75%",
          anchor: "center",
        },
      },
    );
  }

  // ── Register tools & commands ───────────────────────────────────

  pi.registerTool(createLcmGrepTool(getStore, getConversationId));
  pi.registerTool(createLcmDescribeTool(getStore, getConversationId));
  pi.registerTool(createLcmExpandTool(getStore, getConversationId));

  const LCM_SUBCOMMANDS = [
    { value: "stats", label: "stats", description: "Show DB stats, active threshold, and summarizer route" },
    { value: "tree", label: "tree", description: "Show DAG summary tree by depth" },
    { value: "compact", label: "compact", description: "Trigger manual compaction" },
    { value: "settings", label: "settings", description: "Open interactive LCM settings panel" },
    { value: "help", label: "help", description: "Show LCM command list" },
  ];

  pi.registerCommand("lcm", {
    description: "Lossless Context Management v2: stats, tree, compact, settings",
    getArgumentCompletions: (argumentPrefix: string) => {
      const prefix = argumentPrefix.trim().toLowerCase();
      const filtered = LCM_SUBCOMMANDS.filter((item) => item.value.startsWith(prefix));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const sub = args?.trim().split(/\s+/)[0];
      if (sub === "settings") {
        await openSettingsPanel(ctx);
        return;
      }
      const hostCompaction = resolveHostCompactionSettings(
        safeGetHostSettings(),
        ctx.model,
        config.reserveTokens,
      );
      handleLcmCommand({ store, conversationId, config, hostCompaction }, args, ctx);
    },
  });

  pi.registerCommand("lcm-settings", {
    description: "Open LCM v2 settings panel",
    handler: async (_args, ctx) => {
      await openSettingsPanel(ctx);
    },
  });

  // ── Session lifecycle ───────────────────────────────────────────

  pi.on("session_start", async (event: any, ctx: ExtensionContext) => {
    try {
      if (typeof event?.reason === "string" && event.reason !== "startup") {
        resetState();
      }
      initializeSession(ctx);
    } catch (e: any) {
      console.error("[LCM] Failed to initialize:", e?.message ?? e);
      ctx.ui.notify(`LCM init failed: ${e?.message ?? e}`, "warning");
      resetState();
    }
  });

  pi.on("session_shutdown", async (_event: any, ctx: ExtensionContext) => {
    try {
      syncBranchIncremental(ctx);
    } catch {
      // Ignore shutdown sync errors
    }
    resetState();
  });

  pi.on("session_tree", async (_event: SessionTreeEvent, ctx: ExtensionContext) => {
    if (!store || !conversationId || !config.enabled) return;
    // Reset stale hysteresis/leaf watermarks from the abandoned branch and sync the newly selected branch
    autoCompact.reset();
    lastSyncedBranchLen = 0;
    lastSyncedAnchorId = null;
    try {
      syncBranchIncremental(ctx);
    } catch {
      // Non-fatal
    }
    updateStatus(store, conversationId, ctx);
  });

  // ── Message persistence ─────────────────────────────────────────

  pi.on("message_end", async (event: any, ctx: ExtensionContext) => {
    if (!store || !conversationId) return;
    // When sessionManager.getBranch() is available, defer persistence to incremental branch sync
    // at turn_end / agent_before_settle / session_before_compact / session_shutdown so:
    // 1. Late redaction hooks in message_end never leave raw secrets on disk;
    // 2. Every stored row immediately has its canonical entry_id (no custom_message duplicates).
    if (typeof ctx.sessionManager.getBranch === "function") {
      return;
    }
    persistMessage({ store, conversationId }, event.message, null);

    const count = store.getMessageCount(conversationId);
    if (count % 10 === 0) updateStatus(store, conversationId, ctx);
  });

  // ── Clean-boundary auto-compaction (turn_end + agent_before_settle) ──

  async function runBoundaryAutoCompact(
    event: TurnEndEvent | AgentBeforeSettleEvent,
    ctx: ExtensionContext,
  ) {
    if (!store || !engine || !conversationId || !config.enabled) return undefined;

    // Incrementally sync new finalized branch entries (O(new entries) instead of full branch scan;
    // picks up canonical entry_ids, custom_message, branch_summary, and post-redaction content)
    const syncedFromBranch = syncBranchIncremental(ctx);
    if (!syncedFromBranch && event.type === "turn_end") {
      if (event.message && event.messageEntryId) {
        persistMessage({ store, conversationId }, event.message, event.messageEntryId);
      }
      if (Array.isArray(event.toolResults) && Array.isArray(event.toolResultEntryIds)) {
        const len = Math.min(event.toolResults.length, event.toolResultEntryIds.length);
        for (let i = 0; i < len; i++) {
          persistMessage(
            { store, conversationId },
            event.toolResults[i],
            event.toolResultEntryIds[i] ?? null,
          );
        }
      }
    }

    const hostCompaction = resolveHostCompactionSettings(
      safeGetHostSettings(),
      ctx.model,
      config.reserveTokens,
    );

    const res = await autoCompact.maybeCompactOnBoundary({
      event,
      ctx,
      store,
      conversationId,
      config,
      hostCompaction,
      engine,
      deps: buildCompactionDeps(ctx),
      onAfterCompact: () => {
        dbManager.checkpoint();
      },
    });

    updateStatus(store, conversationId, ctx);
    return res;
  }

  pi.on("turn_end", async (event: TurnEndEvent, ctx: ExtensionContext) => {
    return await runBoundaryAutoCompact(event, ctx);
  });

  pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, ctx: ExtensionContext) => {
    return await runBoundaryAutoCompact(event, ctx);
  });

  // ── Native & manual compaction hook (session_before_compact) ────

  pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    if (!store || !engine || !conversationId || !config.enabled) return undefined;

    const { preparation, branchEntries, customInstructions, signal } = event;

    // Sync active branch entries (message, custom_message, branch_summary) and import any non-LCM Pi summary
    const activeBranchEntryIds =
      Array.isArray(branchEntries) && branchEntries.length > 0
        ? new Set(branchEntries.map((e) => e.id).filter(Boolean))
        : undefined;

    if (Array.isArray(branchEntries) && branchEntries.length > 0) {
      store.syncBranchEntries(conversationId, branchEntries);
      ensureExternalCompactionImported(store, conversationId, branchEntries);
    }

    // Scope compaction strictly to context-producing entries before preparation.firstKeptEntryId
    let targetEntryIds: string[] | undefined;
    let prevCompactionIndex = -1;
    let prevKeptIndex = -1;
    let currentTaskPrompt: string | undefined;

    if (Array.isArray(branchEntries) && branchEntries.length > 0 && preparation?.firstKeptEntryId) {
      for (let i = branchEntries.length - 1; i >= 0; i--) {
        const entry = branchEntries[i]!;
        if (entry.type === "compaction") {
          prevCompactionIndex = i;
          const prevId = entry.firstKeptEntryId;
          if (prevId) prevKeptIndex = branchEntries.findIndex((e) => e.id === prevId);
          break;
        }
      }
      const scanStart =
        prevCompactionIndex >= 0
          ? prevKeptIndex >= 0
            ? prevKeptIndex
            : prevCompactionIndex + 1
          : 0;
      const cutIdx = branchEntries.findIndex((e) => e.id === preparation.firstKeptEntryId);
      if (cutIdx <= scanStart) {
        return undefined; // Nothing valid before cut point — do NOT compact kept tail
      }
      targetEntryIds = collectMessageEntryIds(branchEntries, scanStart, cutIdx);
      if (targetEntryIds.length === 0) {
        return undefined;
      }
      currentTaskPrompt = findCurrentTaskPrompt(branchEntries, cutIdx);
    }

    const usage = ctx.getContextUsage?.();

    try {
      const result = await engine.compact(conversationId, buildCompactionDeps(ctx), signal, {
        ...(targetEntryIds ? { targetEntryIds } : {}),
        ...(usage?.contextWindow ? { contextWindow: usage.contextWindow } : {}),
        ...(currentTaskPrompt ? { currentTaskPrompt } : {}),
        ...(activeBranchEntryIds ? { activeBranchEntryIds } : {}),
        ...(customInstructions ? { customInstructions } : {}),
      });

      if (!result) return undefined; // Too few messages or chunk 0 failed -> Pi default handles it

      let finalFirstKeptId = preparation.firstKeptEntryId;
      if (result.chunksFailed > 0) {
        if (!result.firstUncompactedEntryId || !Array.isArray(branchEntries)) {
          return undefined; // Cannot safely clamp cut point -> abort LCM compaction to avoid history hole
        }
        const clamped = clampCutPointBeforeFailedEntry(
          branchEntries,
          result.firstUncompactedEntryId,
          prevKeptIndex,
          prevCompactionIndex,
        );
        if (
          !clamped ||
          !validateFirstKeptEntryId(branchEntries, clamped, prevKeptIndex, prevCompactionIndex)
        ) {
          return undefined;
        }
        finalFirstKeptId = clamped;
      }

      dbManager.checkpoint();
      autoCompact.notifyCompactionCompleted(
        ctx.sessionManager.getLeafId?.() ?? null,
        store.getMaxMessageSeq(conversationId),
      );
      updateStatus(store, conversationId, ctx);

      return {
        compaction: {
          summary: result.summary,
          firstKeptEntryId: finalFirstKeptId,
          tokensBefore: preparation.tokensBefore,
          ...(result.usage ? { usage: result.usage } : {}),
          details: { lcm: { v: 2, stats: store.getStats(conversationId) } },
        },
      };
    } catch (e: any) {
      console.error("[LCM] Compaction failed:", e?.message ?? e);
      ctx.ui.notify(
        `LCM compaction failed: ${e?.message ?? e}. Falling back to default.`,
        "warning",
      );
      return undefined;
    }
  });

  // ── System prompt injection (100% STATIC & cache-safe) ──────────

  pi.on("before_agent_start", async (event: any) => {
    if (!config.enabled) return undefined;

    // Modern Pi API: structured section diffing preserves leading prompt cache
    if (event?.systemPromptOptions?.sections && typeof event.systemPromptOptions.sections === "object") {
      event.systemPromptOptions.sections["lcm"] = LCM_SYSTEM_PREAMBLE;
      return undefined;
    }

    // Fallback for hosts without systemPromptOptions.sections
    if (typeof event?.systemPrompt === "string") {
      return { systemPrompt: `${event.systemPrompt}\n\n${LCM_SYSTEM_PREAMBLE}` };
    }
    return undefined;
  });
}

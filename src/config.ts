/**
 * Configuration resolution: env vars > host/project settings > global settings > defaults.
 * Note: Never call pi.getSettings() from the synchronous extension factory;
 * pass hostSettings from session_start / event / command handlers instead.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir } from "./host.js";

export interface CompactionModelRef {
  provider: string;
  id: string;
}

export interface LcmConfig {
  enabled: boolean;
  dbDir: string;
  // Built-in auto-compaction
  autoCompactEnabled: boolean;
  autoCompactTokens: number;
  autoCompactPercent: number;
  reserveTokens: number;
  // Summarization & chunking
  leafChunkTokens: number;
  leafPassConcurrency: number;
  summarizerMaxTokens: number;
  toolResultMaxChars: number;
  userAssistantMaxChars: number;
  compactionModels: CompactionModelRef[];
  // DAG & assembly
  condensationThreshold: number;
  maxDepth: number;
  maxSummaryTokens: number;
  minMessagesForCompaction: number;
  debugMode: boolean;
}

export interface HostCompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

export function getDefaultDbDir(): string {
  const agentDir = safeGetAgentDir();
  return join(agentDir, "lcm");
}

function safeGetAgentDir(): string {
  try {
    return getAgentDir();
  } catch {
    return join(homedir(), ".pi", "agent");
  }
}

function safeConfigDirName(): string {
  try {
    return CONFIG_DIR_NAME || ".pi";
  } catch {
    return ".pi";
  }
}

export function getDefaultConfig(): LcmConfig {
  return {
    enabled: true,
    dbDir: getDefaultDbDir(),
    autoCompactEnabled: true,
    autoCompactTokens: 140000,
    autoCompactPercent: 0,
    reserveTokens: 16384,
    leafChunkTokens: 24000,
    leafPassConcurrency: 1,
    summarizerMaxTokens: 4096,
    toolResultMaxChars: 14336,
    userAssistantMaxChars: 65536,
    compactionModels: [],
    condensationThreshold: 6,
    maxDepth: 5,
    maxSummaryTokens: 8000,
    minMessagesForCompaction: 10,
    debugMode: false,
  };
}

function readSettingsFile(filePath: string): Record<string, any> {
  try {
    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readLcmFromFiles(cwd?: string, projectTrusted: boolean = false): Partial<LcmConfig> {
  const globalSettings = readSettingsFile(join(safeGetAgentDir(), "settings.json"));
  const globalLcm = (globalSettings.lcm && typeof globalSettings.lcm === "object" ? globalSettings.lcm : {}) as Partial<LcmConfig>;

  if (cwd && projectTrusted) {
    const projectSettings = readSettingsFile(join(cwd, safeConfigDirName(), "settings.json"));
    const projectLcm = (projectSettings.lcm && typeof projectSettings.lcm === "object" ? projectSettings.lcm : {}) as Partial<LcmConfig>;
    return { ...globalLcm, ...projectLcm };
  }

  return globalLcm;
}

function envBool(name: string): boolean | undefined {
  const v = process.env[name];
  if (v === undefined) return undefined;
  return v === "1" || v.toLowerCase() === "true";
}

function envInt(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined) return undefined;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? undefined : n;
}

function parseCompactionModelsEnv(raw: string | undefined): CompactionModelRef[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const models: CompactionModelRef[] = [];
  for (const item of trimmed.split(",")) {
    const part = item.trim();
    const slash = part.indexOf("/");
    if (slash > 0 && slash < part.length - 1) {
      models.push({ provider: part.slice(0, slash), id: part.slice(slash + 1) });
    }
  }
  return models;
}

function sanitizeCompactionModels(value: unknown): CompactionModelRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: CompactionModelRef[] = [];
  for (const item of value) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as any).provider === "string" &&
      typeof (item as any).id === "string" &&
      (item as any).provider.length > 0 &&
      (item as any).id.length > 0
    ) {
      result.push({ provider: (item as any).provider, id: (item as any).id });
    }
  }
  return result;
}

/** Validate dbDir doesn't contain path traversal segments BEFORE normalization. */
function validateDbDir(dir: string): string {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new Error("LCM_DB_DIR must be a non-empty string");
  }
  if (dir.split(/[\\/]/).includes("..")) {
    throw new Error(`LCM_DB_DIR must not contain '..': ${dir}`);
  }
  return resolve(normalize(dir));
}

function safeFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export interface ResolveConfigOptions {
  hostSettings?: Record<string, any>;
  cwd?: string;
  projectTrusted?: boolean;
  /** When true, read directly from settings.json files instead of Pi's cached hostSettings. */
  preferFiles?: boolean;
}

export function resolveConfig(opts?: ResolveConfigOptions): LcmConfig {
  const defaults = getDefaultConfig();

  const fileLcm =
    !opts?.preferFiles && opts?.hostSettings?.lcm && typeof opts.hostSettings.lcm === "object"
      ? (opts.hostSettings.lcm as Partial<LcmConfig>)
      : readLcmFromFiles(opts?.cwd, opts?.projectTrusted ?? false);

  const autoCompactPercentRaw =
    envInt("LCM_AUTO_COMPACT_PERCENT") ??
    safeFiniteNumber(fileLcm.autoCompactPercent) ??
    defaults.autoCompactPercent;

  return {
    enabled: envBool("LCM_ENABLED") ?? safeBool(fileLcm.enabled) ?? defaults.enabled,
    dbDir: validateDbDir(
      process.env.LCM_DB_DIR ??
        (typeof fileLcm.dbDir === "string" ? fileLcm.dbDir : undefined) ??
        defaults.dbDir,
    ),
    autoCompactEnabled:
      envBool("LCM_AUTO_COMPACT") ??
      safeBool(fileLcm.autoCompactEnabled) ??
      defaults.autoCompactEnabled,
    autoCompactTokens: Math.max(
      0,
      envInt("LCM_AUTO_COMPACT_TOKENS") ??
        safeFiniteNumber(fileLcm.autoCompactTokens) ??
        defaults.autoCompactTokens,
    ),
    autoCompactPercent: Math.max(0, Math.min(95, autoCompactPercentRaw)),
    reserveTokens: Math.max(
      0,
      envInt("LCM_RESERVE_TOKENS") ??
        safeFiniteNumber(fileLcm.reserveTokens) ??
        defaults.reserveTokens,
    ),
    leafChunkTokens: Math.max(
      500,
      envInt("LCM_LEAF_CHUNK_TOKENS") ??
        safeFiniteNumber(fileLcm.leafChunkTokens) ??
        defaults.leafChunkTokens,
    ),
    leafPassConcurrency: Math.max(
      1,
      envInt("LCM_LEAF_CONCURRENCY") ??
        safeFiniteNumber(fileLcm.leafPassConcurrency) ??
        defaults.leafPassConcurrency,
    ),
    summarizerMaxTokens: Math.max(
      512,
      envInt("LCM_SUMMARIZER_MAX_TOKENS") ??
        safeFiniteNumber(fileLcm.summarizerMaxTokens) ??
        defaults.summarizerMaxTokens,
    ),
    toolResultMaxChars: Math.max(
      2000,
      envInt("LCM_TOOL_RESULT_MAX_CHARS") ??
        safeFiniteNumber(fileLcm.toolResultMaxChars) ??
        defaults.toolResultMaxChars,
    ),
    userAssistantMaxChars: Math.max(
      4000,
      envInt("LCM_USER_ASSISTANT_MAX_CHARS") ??
        safeFiniteNumber(fileLcm.userAssistantMaxChars) ??
        defaults.userAssistantMaxChars,
    ),
    compactionModels:
      parseCompactionModelsEnv(process.env.LCM_COMPACTION_MODELS) ??
      sanitizeCompactionModels(fileLcm.compactionModels) ??
      defaults.compactionModels,
    condensationThreshold: Math.max(
      2,
      envInt("LCM_CONDENSATION_THRESHOLD") ??
        safeFiniteNumber(fileLcm.condensationThreshold) ??
        defaults.condensationThreshold,
    ),
    maxDepth: Math.max(
      1,
      envInt("LCM_MAX_DEPTH") ?? safeFiniteNumber(fileLcm.maxDepth) ?? defaults.maxDepth,
    ),
    maxSummaryTokens: Math.max(
      500,
      envInt("LCM_MAX_SUMMARY_TOKENS") ??
        safeFiniteNumber(fileLcm.maxSummaryTokens) ??
        defaults.maxSummaryTokens,
    ),
    minMessagesForCompaction: Math.max(
      2,
      envInt("LCM_MIN_MESSAGES") ??
        safeFiniteNumber(fileLcm.minMessagesForCompaction) ??
        defaults.minMessagesForCompaction,
    ),
    debugMode: envBool("LCM_DEBUG") ?? safeBool(fileLcm.debugMode) ?? defaults.debugMode,
  };
}

/**
 * Resolve effective Pi compaction settings (enabled, reserveTokens, keepRecentTokens),
 * honoring per-model `compaction.modelOverrides["provider/modelId"]` per pi.dev spec.
 */
export function resolveHostCompactionSettings(
  hostSettings: Record<string, any> | undefined,
  model: Model<any> | undefined,
  fallbackReserveTokens: number = 16384,
): HostCompactionSettings {
  const compaction = hostSettings?.compaction;
  const enabled = typeof compaction?.enabled === "boolean" ? compaction.enabled : true;

  let reserveTokens =
    typeof compaction?.reserveTokens === "number" && Number.isFinite(compaction.reserveTokens) && compaction.reserveTokens >= 0
      ? compaction.reserveTokens
      : fallbackReserveTokens;

  let keepRecentTokens =
    typeof compaction?.keepRecentTokens === "number" && Number.isFinite(compaction.keepRecentTokens) && compaction.keepRecentTokens >= 0
      ? compaction.keepRecentTokens
      : 20000;

  if (model && compaction?.modelOverrides && typeof compaction.modelOverrides === "object") {
    const key = `${model.provider}/${model.id}`;
    const override = compaction.modelOverrides[key];
    if (override && typeof override === "object") {
      if (typeof override.reserveTokens === "number" && Number.isFinite(override.reserveTokens) && override.reserveTokens >= 0) {
        reserveTokens = override.reserveTokens;
      }
      if (typeof override.keepRecentTokens === "number" && Number.isFinite(override.keepRecentTokens) && override.keepRecentTokens >= 0) {
        keepRecentTokens = override.keepRecentTokens;
      }
    }
  }

  return { enabled, reserveTokens, keepRecentTokens };
}

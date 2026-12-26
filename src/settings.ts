/**
 * Settings persistence: load/save LCM config from Pi's settings.json.
 * Respects Pi's project trust boundary and uses atomic temp-file + rename writes.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LcmConfig } from "./config.js";
import { CONFIG_DIR_NAME, getAgentDir } from "./host.js";

export const SETTINGS_KEY = "lcm";

export type SettingsScope = "global" | "project";
export type ConfigSource = SettingsScope | "default";

export interface LoadedConfig {
  config: Partial<LcmConfig>;
  source: ConfigSource;
  globalPath: string;
  projectPath: string;
}

function readJsonFile(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

export function getGlobalSettingsPath(): string {
  try {
    return path.join(getAgentDir(), "settings.json");
  } catch {
    return path.join(os.homedir(), ".pi", "agent", "settings.json");
  }
}

export function getProjectSettingsPath(cwd: string): string {
  let dirName = ".pi";
  try {
    dirName = CONFIG_DIR_NAME || ".pi";
  } catch {
    dirName = ".pi";
  }
  return path.join(cwd, dirName, "settings.json");
}

export function hasProjectLcmSettings(cwd: string, projectTrusted: boolean = true): boolean {
  if (!projectTrusted) return false;
  const projectRaw = readJsonFile(getProjectSettingsPath(cwd))[SETTINGS_KEY];
  return Boolean(
    projectRaw &&
      typeof projectRaw === "object" &&
      !Array.isArray(projectRaw) &&
      Object.keys(projectRaw as Record<string, unknown>).length > 0,
  );
}

export function loadSettings(cwd: string, projectTrusted: boolean = true): LoadedConfig {
  const globalPath = getGlobalSettingsPath();
  const projectPath = getProjectSettingsPath(cwd);

  if (projectTrusted) {
    const projectRaw = readJsonFile(projectPath)[SETTINGS_KEY];
    if (projectRaw && typeof projectRaw === "object") {
      return { config: projectRaw as Partial<LcmConfig>, source: "project", globalPath, projectPath };
    }
  }

  const globalRaw = readJsonFile(globalPath)[SETTINGS_KEY];
  if (globalRaw && typeof globalRaw === "object") {
    return { config: globalRaw as Partial<LcmConfig>, source: "global", globalPath, projectPath };
  }

  return { config: {}, source: "default", globalPath, projectPath };
}

export function saveSettings(
  config: Partial<LcmConfig>,
  scope: SettingsScope,
  cwd: string,
  projectTrusted: boolean = true,
): string {
  if (scope === "project" && !projectTrusted) {
    throw new Error("Cannot save project settings for an untrusted project.");
  }

  const settingsPath =
    scope === "project" ? getProjectSettingsPath(cwd) : getGlobalSettingsPath();

  const settings = readJsonFile(settingsPath);
  const existing =
    settings[SETTINGS_KEY] && typeof settings[SETTINGS_KEY] === "object"
      ? (settings[SETTINGS_KEY] as Record<string, unknown>)
      : {};
  settings[SETTINGS_KEY] = { ...existing, ...config };

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, settingsPath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
  }

  return settingsPath;
}

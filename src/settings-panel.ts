/**
 * LCM Settings Panel — interactive TUI overlay.
 *
 * Implements Pi's Component interface: render(width) / handleInput(data) / invalidate().
 * Opened via ctx.ui.custom() with overlay: true.
 */

import type { LcmConfig } from "./config.js";
import type { LcmStats } from "./db/store.js";
import { Key, matchesKey, truncateToWidth } from "./host.js";
import type { SettingsScope } from "./settings.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
const green = (s: string) => `\x1b[32m${s}\x1b[39m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[39m`;
const red = (s: string) => `\x1b[31m${s}\x1b[39m`;
const border = (s: string) => `\x1b[2m\x1b[36m${s}\x1b[39m\x1b[22m`;

const ANSI_RE = /\x1b\[[0-9;]*m/g;
function visLen(s: string): number {
  return s.replace(ANSI_RE, "").length;
}

function padRightVisible(s: string, width: number): string {
  const truncated = truncateToWidth(s, width);
  const pad = Math.max(0, width - visLen(truncated));
  return truncated + " ".repeat(pad);
}

interface SettingRow {
  key: keyof LcmConfig;
  label: string;
  type: "boolean" | "number";
  description: string;
  min?: number;
  max?: number;
  step?: number;
  format?: "tokens" | "percent" | "int";
}

const ROWS: SettingRow[] = [
  { key: "enabled", label: "Enabled", type: "boolean", description: "Enable lossless context management" },
  { key: "autoCompactEnabled", label: "Auto Compact", type: "boolean", description: "Built-in boundary auto-compaction" },
  { key: "autoCompactTokens", label: "Auto Tokens", type: "number", description: "Fixed token threshold (0 = off)", min: 0, max: 500000, step: 10000, format: "tokens" },
  { key: "autoCompactPercent", label: "Auto %", type: "number", description: "Optional % of contextWindow (0 = off)", min: 0, max: 95, step: 5, format: "percent" },
  { key: "leafChunkTokens", label: "Chunk Size", type: "number", description: "Target tokens per leaf chunk", min: 2000, max: 64000, step: 2000, format: "tokens" },
  { key: "leafPassConcurrency", label: "Workers", type: "number", description: "Parallel leaf summarization workers", min: 1, max: 8, step: 1, format: "int" },
  { key: "summarizerMaxTokens", label: "Sum MaxTok", type: "number", description: "Max output tokens per summary call", min: 1024, max: 16384, step: 512, format: "tokens" },
  { key: "condensationThreshold", label: "Condense At", type: "number", description: "Summaries at one depth before condensing", min: 2, max: 20, step: 1, format: "int" },
  { key: "maxDepth", label: "Max Depth", type: "number", description: "Maximum DAG depth", min: 1, max: 10, step: 1, format: "int" },
  { key: "maxSummaryTokens", label: "Summary Cap", type: "number", description: "Assembled compaction output token budget", min: 1000, max: 32000, step: 1000, format: "tokens" },
  { key: "minMessagesForCompaction", label: "Min Msgs", type: "number", description: "Min messages for DAG compaction", min: 2, max: 50, step: 1, format: "int" },
  { key: "debugMode", label: "Debug", type: "boolean", description: "Verbose notifications and logging" },
];

const SCOPE_ROW = 0;
const FIRST_SETTING_ROW = 1;

export interface LcmPanelDeps {
  config: LcmConfig;
  scope: SettingsScope;
  cwd: string;
  projectTrusted: boolean;
  stats: LcmStats | null;
  save: (config: LcmConfig, scope: SettingsScope, cwd: string) => void;
}

export class LcmSettingsPanel {
  onClose?: () => void;

  private row = 0;
  private cw?: number;
  private cl?: string[];
  private deps: LcmPanelDeps;

  constructor(deps: LcmPanelDeps) {
    this.deps = deps;
  }

  render(width: number): string[] {
    if (this.cl && this.cw === width) return this.cl;

    const boxW = Math.max(36, Math.min(width, 62));
    const innerW = boxW - 4; // "│ " + content + " │"
    const lw = 14;
    const { config, stats, scope } = this.deps;

    const rowLine = (content: string) =>
      `${border("│")} ${padRightVisible(content, innerW)} ${border("│")}`;
    const divider = () => border(`├${"─".repeat(boxW - 2)}┤`);

    // Top border with title & live stats badge
    const titleText = ` ${bold("pi-lcm-v2")} ${dim("settings")} `;
    const statsText = stats ? ` ${dim(`${stats.messages}msg/${stats.summaries}sum D${stats.maxDepth}`)} ` : "";
    const topFill = Math.max(1, boxW - 4 - visLen(titleText) - visLen(statsText));
    const topBorder =
      border("╭─") + titleText + border("─".repeat(topFill)) + statsText + border("─╮");

    // Bottom border with keybinding legend
    const footerText = ` ${dim("enter toggle · ←/→ adjust · esc close")} `;
    const bottomFill = Math.max(1, boxW - 3 - visLen(footerText));
    const bottomBorder =
      border("╰─") + footerText + border("─".repeat(bottomFill) + "╯");

    const lines: string[] = [];
    lines.push(topBorder);

    // Scope row
    const scopeSel = this.row === SCOPE_ROW;
    const scopePfx = scopeSel ? cyan("▸ ") : "  ";
    const scopeLabel = (scopeSel ? bold("Scope") : "Scope") + " ".repeat(Math.max(1, lw - 5));
    const scopeVal = scope === "project" ? green("Project") : cyan("Global");
    const scopeHint = scopeSel
      ? this.deps.projectTrusted
        ? dim("  [enter]")
        : dim("  [untrusted project]")
      : "";
    lines.push(rowLine(`${scopePfx}${scopeLabel}${scopeVal}${scopeHint}`));
    lines.push(divider());

    // Setting rows
    let activeDescription =
      scope === "project"
        ? "Saved to .pi/settings.json for this project"
        : "Saved to ~/.pi/agent/settings.json globally";

    for (let i = 0; i < ROWS.length; i++) {
      const s = ROWS[i]!;
      const sel = this.row === FIRST_SETTING_ROW + i;
      const pfx = sel ? cyan("▸ ") : "  ";
      const labelPad = " ".repeat(Math.max(1, lw - s.label.length));
      const label = (sel ? bold(s.label) : s.label) + labelPad;
      const val = this.fmtVal(s, (config as any)[s.key]);
      const hint = sel ? this.hint(s) : "";
      lines.push(rowLine(`${pfx}${label}${val}${hint}`));
      if (sel) {
        activeDescription = s.description;
      }
    }

    // Fixed description bar (panel height stays stable while navigating)
    lines.push(divider());
    lines.push(rowLine(dim(activeDescription)));
    lines.push(bottomBorder);

    this.cl = lines;
    this.cw = width;
    return lines;
  }

  handleInput(data: string): void {
    const totalRows = 1 + ROWS.length;

    if (matchesKey(data, Key.escape)) {
      this.onClose?.();
      return;
    }

    if (matchesKey(data, Key.up)) {
      this.row = this.row === 0 ? totalRows - 1 : this.row - 1;
      this.invalidate();
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.row = this.row === totalRows - 1 ? 0 : this.row + 1;
      this.invalidate();
      return;
    }

    if (matchesKey(data, Key.enter)) {
      if (this.row === SCOPE_ROW) {
        if (this.deps.scope === "global" && !this.deps.projectTrusted) {
          return;
        }
        this.deps.scope = this.deps.scope === "project" ? "global" : "project";
        this.save();
      } else {
        const s = ROWS[this.row - FIRST_SETTING_ROW];
        if (s?.type === "boolean") {
          (this.deps.config as any)[s.key] = !(this.deps.config as any)[s.key];
          this.save();
        } else if (s?.type === "number") {
          this.adjust(s, 1);
        }
      }
      this.invalidate();
      return;
    }

    if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
      if (this.row >= FIRST_SETTING_ROW) {
        const s = ROWS[this.row - FIRST_SETTING_ROW];
        if (s?.type === "number") {
          this.adjust(s, matchesKey(data, Key.left) ? -1 : 1);
          this.invalidate();
        }
      }
    }
  }

  invalidate(): void {
    this.cw = undefined;
    this.cl = undefined;
  }

  private adjust(s: SettingRow, dir: number): void {
    const cur = Number((this.deps.config as any)[s.key] ?? 0);
    const step = s.step ?? 1;
    const min = s.min ?? 0;
    const max = s.max ?? Infinity;
    (this.deps.config as any)[s.key] = Math.max(min, Math.min(max, cur + dir * step));
    this.save();
  }

  private save(): void {
    this.deps.save(this.deps.config, this.deps.scope, this.deps.cwd);
  }

  private fmtVal(s: SettingRow, v: any): string {
    if (s.type === "boolean") return v ? green("On") : red("Off");
    const n = Number(v);
    if (s.format === "tokens") {
      return n === 0 ? dim("Off") : cyan(`${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}K`);
    }
    if (s.format === "percent") {
      return n === 0 ? dim("Off") : cyan(`${n}%`);
    }
    return cyan(String(n));
  }

  private fmtBound(s: SettingRow, n: number): string {
    if (s.format === "tokens") {
      return n === 0 ? "0" : `${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}K`;
    }
    if (s.format === "percent") return `${n}%`;
    return String(n);
  }

  private hint(s: SettingRow): string {
    if (s.type === "boolean") return dim("  [enter]");
    return dim(`  [←/→ ${this.fmtBound(s, s.min ?? 0)}–${this.fmtBound(s, s.max ?? 0)}]`);
  }
}

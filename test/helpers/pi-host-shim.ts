/**
 * Test-only shim for host-provided @earendil-works/* modules.
 * Mirrors the exact runtime semantics of Pi SDK v1.10.0 for unit & integration tests.
 */

import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_DIR_NAME = ".pi";

export function getAgentDir(): string {
  return join(homedir(), CONFIG_DIR_NAME, "agent");
}

export function defineTool<T>(tool: T): T {
  return tool;
}

export function StringEnum<const T extends readonly string[]>(
  values: T,
  options?: Record<string, unknown>,
) {
  return {
    type: "string",
    enum: [...values],
    ...(options ?? {}),
  };
}

export function uuidv7(): string {
  return randomUUID();
}

export function clampThinkingLevel(model: any, level: string): string {
  if (!model?.reasoning) return "off";
  const map = model.thinkingLevelMap;
  if (level === "off" && map && map.off === null) {
    return "minimal";
  }
  return level;
}

function estimateEntryTokens(entry: any): number {
  if (!entry || entry.type !== "message" || !entry.message) return 0;
  const msg = entry.message;
  if (typeof msg.content === "string") return Math.ceil(msg.content.length / 4);
  if (Array.isArray(msg.content)) {
    let chars = 0;
    for (const block of msg.content) {
      if (block?.type === "text" && typeof block.text === "string") chars += block.text.length;
      else if (block?.type === "thinking" && typeof block.thinking === "string") chars += block.thinking.length;
      else if (block?.type === "toolCall") chars += String(block.name ?? "").length + JSON.stringify(block.arguments ?? {}).length;
    }
    return Math.ceil(chars / 4);
  }
  if (typeof msg.output === "string") return Math.ceil((String(msg.command ?? "").length + msg.output.length) / 4);
  if (typeof msg.summary === "string") return Math.ceil(msg.summary.length / 4);
  return 0;
}

function isCutPointEntry(entry: any): boolean {
  if (!entry) return false;
  if (entry.type === "custom_message" || entry.type === "branch_summary") return true;
  if (entry.type !== "message" || !entry.message) return false;
  const role = entry.message.role;
  return role === "user" || role === "assistant" || role === "bashExecution" || role === "custom";
}

function isTurnStartEntry(entry: any): boolean {
  return entry?.type === "message" && entry.message?.role === "user";
}

/**
 * Faithful mirror of Pi's findCutPoint(entries, startIndex, endIndex, keepRecentTokens).
 * Walks backwards accumulating tokens until >= keepRecentTokens, cutting only at valid
 * cut points (never toolResult).
 */
export function findCutPoint(
  entries: any[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
): { firstKeptEntryIndex: number; turnStartIndex: number; isSplitTurn: boolean } {
  const cutPoints: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    if (entries[i]?.type !== "compaction" && isCutPointEntry(entries[i])) {
      cutPoints.push(i);
    }
  }
  if (cutPoints.length === 0) {
    return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }

  let accumulated = 0;
  let cutIndex = cutPoints[0];
  for (let i = endIndex - 1; i >= startIndex; i--) {
    const tokens = estimateEntryTokens(entries[i]);
    if (tokens === 0) continue;
    accumulated += tokens;
    if (accumulated >= keepRecentTokens) {
      cutIndex = cutPoints.find((c) => c >= i) ?? cutPoints[cutPoints.length - 1];
      break;
    }
  }

  const startsTurn = isTurnStartEntry(entries[cutIndex]);
  let turnStartIndex = -1;
  if (!startsTurn) {
    for (let i = cutIndex; i >= startIndex; i--) {
      if (isTurnStartEntry(entries[i])) {
        turnStartIndex = i;
        break;
      }
    }
  }

  return {
    firstKeptEntryIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !startsTurn && turnStartIndex !== -1,
  };
}

export const Key = {
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  enter: "\r",
};

export function matchesKey(data: string, key: string): boolean {
  return data === key;
}

const ANSI_STRIP_RE = /\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*\x07/g;

function codePointWidth(cp: number): number {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // Wide CJK, Hangul, Fullwidth, and Emoji ranges
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  ) {
    return 2;
  }
  return 1;
}

export function visibleWidth(text: string): number {
  const clean = text.replace(ANSI_STRIP_RE, "");
  let w = 0;
  for (const ch of clean) {
    w += codePointWidth(ch.codePointAt(0)!);
  }
  return w;
}

export function truncateToWidth(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  let out = "";
  let col = 0;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
      const m = text.slice(i).match(/^\x1b\[[0-9;]*[a-zA-Z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = codePointWidth(cp);
    if (col + cw > width) break;
    out += ch;
    col += cw;
    i += ch.length;
  }
  return out;
}

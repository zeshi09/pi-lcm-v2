/**
 * Shared utilities: Unicode-aware token estimation, text extraction, formatting, FTS5 sanitization.
 */

import { createHash, randomUUID } from "node:crypto";
import vm from "node:vm";

// ── Token estimation ──────────────────────────────────────────────

/**
 * Conservative, Unicode-aware token heuristic:
 * - ASCII chars (~English/code): ~3.5 chars per token
 * - Non-ASCII chars (Cyrillic, CJK, symbols): ~1.8 chars per token
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 3.5 + nonAscii / 1.8);
}

// ── Safe UTF-16 slicing (no split surrogate pairs) ────────────────

export function sliceStartSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1; // avoid leaving dangling high surrogate
  }
  return text.slice(0, end);
}

export function sliceEndSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start += 1; // avoid starting on dangling low surrogate
  }
  return text.slice(start);
}

// ── UUID ──────────────────────────────────────────────────────────

export function uuid(): string {
  return randomUUID();
}

// ── Path hashing ──────────────────────────────────────────────────

/** SHA-256 of cwd, truncated to 16 hex chars. Used for DB filename. */
export function hashCwd(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 16);
}

// ── Text extraction from AgentMessage ─────────────────────────────

/**
 * Extract searchable plaintext from any AgentMessage type.
 * This is the core function that determines search quality.
 */
export function extractSearchableText(message: any): string {
  if (!message || !message.role) return "";

  switch (message.role) {
    case "user": {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.content)) return "";
      return message.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n");
    }

    case "assistant": {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.content)) return "";
      const parts: string[] = [];
      for (const block of message.content) {
        if (block?.type === "text" && typeof block.text === "string") {
          parts.push(block.text);
        } else if (block?.type === "toolCall") {
          let argsStr = "";
          try {
            argsStr = JSON.stringify(block.arguments ?? {});
          } catch {
            argsStr = "{}";
          }
          parts.push(`[tool: ${block.name}(${argsStr})]`);
        }
        // Intentionally skip thinking blocks — internal reasoning
      }
      return parts.join("\n");
    }

    case "toolResult": {
      let resultText = "";
      if (typeof message.content === "string") {
        resultText = message.content;
      } else if (Array.isArray(message.content)) {
        resultText = message.content
          .filter((b: any) => b?.type === "text" && typeof b.text === "string")
          .map((b: any) => b.text)
          .join("\n");
      }
      return `[${message.toolName ?? "tool"}] ${resultText}`;
    }

    case "bashExecution":
      return `$ ${message.command ?? ""}\n${message.output ?? ""}`;

    case "custom": {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.content)) return "";
      return message.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n");
    }

    case "compactionSummary":
    case "branchSummary":
      return typeof message.summary === "string" ? message.summary : "";

    default:
      return "";
  }
}

/**
 * Extract a discriminator key from AgentMessage so parallel tool results
 * finishing in the same millisecond never collide in dedup_hash.
 */
export function extractDedupExtraKey(message: any): string {
  if (!message) return "";
  if (typeof message.toolCallId === "string" && message.toolCallId.length > 0) {
    return `tc:${message.toolCallId}`;
  }
  if (message.role === "assistant" && Array.isArray(message.content)) {
    const callIds = message.content
      .filter((b: any) => b?.type === "toolCall" && typeof b.id === "string")
      .map((b: any) => b.id);
    if (callIds.length > 0) return `calls:${callIds.join(",")}`;
  }
  return "";
}

/**
 * Convert a Pi SessionEntry that contributes visible conversation context
 * (`message`, `custom_message`, or `branch_summary`) into a storable AgentMessage-like object.
 * Excludes transcript-internal `system` / `compactionSummary` checkpoints and non-context metadata.
 */
export function sessionEntryToStorableMessage(entry: any): any | null {
  if (!entry || !entry.id) return null;

  if (entry.type === "message" && entry.message && entry.message.role) {
    if (entry.message.role === "system" || entry.message.role === "compactionSummary") {
      return null;
    }
    return entry.message;
  }

  const ts =
    typeof entry.timestamp === "string"
      ? Date.parse(entry.timestamp) || Date.now()
      : typeof entry.timestamp === "number"
        ? entry.timestamp
        : Date.now();

  if (entry.type === "custom_message") {
    return {
      role: "custom",
      customType: entry.customType ?? "custom",
      content: entry.content ?? "",
      display: entry.display ?? false,
      timestamp: ts,
    };
  }

  if (entry.type === "branch_summary" && typeof entry.summary === "string") {
    return {
      role: "branchSummary",
      summary: entry.summary,
      fromId: entry.fromId,
      timestamp: ts,
    };
  }

  return null;
}

/**
 * Apply a Pi 1.10+ `context_edit` replacement payload to a storable message,
 * matching Pi's `projectContextEntry()` semantics 1:1.
 */
export function applyContextEditToMessage(
  message: any,
  replacement: { content: unknown },
): any {
  if (!message || !message.role) return message;
  if (
    message.role !== "user" &&
    message.role !== "assistant" &&
    message.role !== "toolResult" &&
    message.role !== "custom"
  ) {
    return message;
  }
  const content =
    (message.role === "assistant" || message.role === "toolResult") &&
    typeof replacement.content === "string"
      ? [{ type: "text", text: replacement.content }]
      : replacement.content;
  return { ...message, content };
}

// ── Safe timeout-enforced RegExp execution (ReDoS protection via node:vm) ──

export class RegexTimeoutError extends Error {
  public readonly partialHits?: number[];

  constructor(pattern: string, timeoutMs: number, partialHits?: number[]) {
    super(`Regex pattern "${pattern}" timed out after ${timeoutMs}ms (potential catastrophic backtracking)`);
    this.name = "RegexTimeoutError";
    if (partialHits && partialHits.length > 0) {
      this.partialHits = partialHits;
    }
  }
}

export interface SafeRegex {
  test(text: string, timeoutMs?: number): boolean;
  exec(text: string, timeoutMs?: number): { index: number; match: string } | null;
  /** Test a batch of lines inside a single VM entry (avoids per-line VM boundary overhead). */
  matchBatch(lines: string[], timeoutMs?: number): number[];
}

const VM_TEST_SCRIPT = new vm.Script("__re.test(__text)");
const VM_EXEC_SCRIPT = new vm.Script("(() => { const m = __re.exec(__text); return m ? { index: m.index, match: m[0] } : null; })()");
const VM_BATCH_SCRIPT = new vm.Script(
  "for (let i = 0; i < __batch.length; i++) { if (__re.test(__batch[i])) __hits.push(i); }",
);

/**
 * Compile a RegExp inside an isolated V8 `node:vm` context so every `.test()` / `.exec()`
 * call is interruptible by V8's hard execution timeout (true ReDoS protection without
 * brittle heuristics or false positives on benign patterns like `(\w+\.)+ts`).
 */
export function createSafeRegex(pattern: string, flags: string = "i", defaultTimeoutMs: number = 150): SafeRegex {
  if (pattern.length > 500) {
    throw new Error(`Regex pattern too long (${pattern.length} chars, max 500)`);
  }

  // Validate syntax eagerly in host context for clean SyntaxError messages
  new RegExp(pattern, flags);

  const sandbox: { __re: RegExp | null; __text: string; __batch: string[]; __hits: number[] } = {
    __re: null,
    __text: "",
    __batch: [],
    __hits: [],
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(`__re = new RegExp(${JSON.stringify(pattern)}, ${JSON.stringify(flags)})`, context, {
    timeout: Math.max(50, defaultTimeoutMs),
  });

  return {
    test(text: string, timeoutMs: number = defaultTimeoutMs): boolean {
      const limit = Math.max(10, Math.floor(timeoutMs));
      sandbox.__text = text;
      try {
        return Boolean(VM_TEST_SCRIPT.runInContext(context, { timeout: limit }));
      } catch (e: any) {
        if (e?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          throw new RegexTimeoutError(pattern, limit);
        }
        throw e;
      } finally {
        sandbox.__text = "";
      }
    },
    exec(text: string, timeoutMs: number = defaultTimeoutMs): { index: number; match: string } | null {
      const limit = Math.max(10, Math.floor(timeoutMs));
      sandbox.__text = text;
      try {
        return VM_EXEC_SCRIPT.runInContext(context, { timeout: limit }) as { index: number; match: string } | null;
      } catch (e: any) {
        if (e?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          throw new RegexTimeoutError(pattern, limit);
        }
        throw e;
      } finally {
        sandbox.__text = "";
      }
    },
    matchBatch(lines: string[], timeoutMs: number = defaultTimeoutMs): number[] {
      const limit = Math.max(10, Math.floor(timeoutMs));
      sandbox.__batch = lines;
      sandbox.__hits = [];
      try {
        VM_BATCH_SCRIPT.runInContext(context, { timeout: limit });
        return [...sandbox.__hits];
      } catch (e: any) {
        if (e?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
          throw new RegexTimeoutError(pattern, limit, [...sandbox.__hits]);
        }
        throw e;
      } finally {
        sandbox.__batch = [];
        sandbox.__hits = [];
      }
    },
  };
}

// ── Snippet extraction ────────────────────────────────────────────

export function extractSnippet(
  text: string,
  query: string,
  contextChars: number = 200,
  isRegex: boolean = false,
): string {
  if (!query) {
    return text.length <= contextChars ? text : sliceStartSafe(text, contextChars) + "...";
  }

  let idx = -1;
  let matchLen = query.length;

  if (isRegex) {
    try {
      const safeRe = createSafeRegex(query, "i", 60);
      const m = safeRe.exec(text.length > 100000 ? text.slice(0, 100000) : text, 60);
      if (m) {
        idx = m.index;
        matchLen = Math.max(1, m.match.length);
      }
    } catch {
      // Fall through to literal matching or start snippet
    }
  } else {
    const lowerText = text.toLowerCase();
    const lowerQuery = query.toLowerCase();
    idx = lowerText.indexOf(lowerQuery);

    // Multi-word FTS5 fallback: find the first matching query token if exact phrase didn't match
    if (idx === -1) {
      const tokens = lowerQuery.split(/\s+/).filter((t) => t.length >= 2);
      for (const tok of tokens) {
        const tIdx = lowerText.indexOf(tok);
        if (tIdx !== -1) {
          idx = tIdx;
          matchLen = tok.length;
          break;
        }
      }
    }
  }

  if (idx === -1) {
    return text.length <= contextChars ? text : sliceStartSafe(text, contextChars) + "...";
  }

  const half = Math.floor(contextChars / 2);
  let start = Math.max(0, idx - half);
  let end = Math.min(text.length, idx + matchLen + half);

  // Avoid splitting surrogate pairs at snippet boundaries
  if (start > 0 && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) {
    start += 1;
  }
  if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }

  let snippet = text.slice(start, end);
  if (start > 0) snippet = "..." + snippet;
  if (end < text.length) snippet = snippet + "...";

  return snippet;
}

// ── Time formatting ───────────────────────────────────────────────

export function timeAgo(timestampMs: number): string {
  const diff = Math.max(0, Date.now() - timestampMs);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ── FTS5 query sanitization ───────────────────────────────────────

/**
 * Escape FTS5 special characters by wrapping each token in double quotes.
 * Prevents FTS5 syntax injection (AND, OR, NOT, NEAR, column filters).
 */
export function sanitizeFtsQuery(query: string): string {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(" ");
}

// ── Concurrent execution ──────────────────────────────────────────

export async function mapConcurrent<T, U>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<U>,
): Promise<PromiseSettledResult<U>[]> {
  const results: PromiseSettledResult<U>[] = new Array(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      try {
        const value = await fn(items[i]!, i);
        results[i] = { status: "fulfilled", value };
      } catch (reason: any) {
        results[i] = { status: "rejected", reason };
      }
    }
  };

  const workers = Math.max(1, Math.min(concurrency, items.length));
  if (items.length === 0) return [];
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

/**
 * lcm_grep: Search all conversation history (including compacted messages)
 * or inspect a specific truncated message by `message_id` with safe pagination.
 */

import { Type } from "typebox";
import type { LcmStore, SearchResult } from "../db/store.js";
import { defineTool, StringEnum } from "../host.js";
import { LCM_TOOL_GUIDELINES } from "../context.js";
import { createSafeRegex, extractSnippet, RegexTimeoutError, sliceStartSafe, timeAgo } from "../utils.js";

const DEFAULT_MAX_CHARS = 16000;
const HARD_MAX_CHARS = 32000; // ~8K tokens hard ceiling to prevent context blowup
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLcmGrepTool(
  getStore: () => LcmStore | null,
  getConversationId: () => string | null,
) {
  return defineTool({
    name: "lcm_grep",
    label: "LCM Search",
    description:
      "Search through all past conversation messages and summaries (including compacted ones), " +
      "or inspect a specific truncated message by `message_id` with offset/max_chars pagination. " +
      "Returns snippets with context around matches, or a bounded slice when inspecting by message_id.",
    promptSnippet: "Search all conversation history or inspect truncated tool outputs by message_id",
    promptGuidelines: [...LCM_TOOL_GUIDELINES],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Search query (text or regex pattern)" })),
      message_id: Type.Optional(
        Type.String({
          description:
            "Exact or prefix msg_id from a truncated toolResult marker to inspect directly with pagination",
        }),
      ),
      mode: Type.Optional(
        StringEnum(["text", "regex"] as const, {
          description: "Search mode: 'text' (FTS5, default) or 'regex'",
        }),
      ),
      scope: Type.Optional(
        StringEnum(["messages", "summaries", "all"] as const, {
          description: "Where to search (default 'all')",
        }),
      ),
      limit: Type.Optional(Type.Number({ description: "Max results (default 20, max 100)" })),
      after: Type.Optional(Type.String({ description: "Only messages after this ISO timestamp" })),
      before: Type.Optional(Type.String({ description: "Only messages before this ISO timestamp" })),
      full: Type.Optional(
        Type.Boolean({
          description:
            "Return bounded full content (up to max_chars, hard cap 32000 chars) instead of snippets",
        }),
      ),
      offset: Type.Optional(
        Type.Number({ description: "Character offset when inspecting a message by message_id (default 0)" }),
      ),
      max_chars: Type.Optional(
        Type.Number({
          description: `Max characters returned per message/slice (default ${DEFAULT_MAX_CHARS}, hard max ${HARD_MAX_CHARS})`,
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx): Promise<{
      content: Array<{ type: "text"; text: string }>;
      isError?: boolean;
      details: Record<string, unknown>;
    }> {
      const store = getStore();
      const conversationId = getConversationId();

      if (!store || !conversationId) {
        return {
          content: [{ type: "text" as const, text: "LCM not initialized for this session." }],
          isError: true,
          details: {},
        };
      }

      const maxChars = Math.max(
        200,
        Math.min(Math.floor(params.max_chars ?? DEFAULT_MAX_CHARS), HARD_MAX_CHARS),
      );
      const offset = Math.max(0, Math.floor(params.offset ?? 0));

      // Direct message_id lookup (also auto-detected if query is a bare UUID)
      const directMessageId =
        params.message_id?.trim() ||
        (params.query && UUID_RE.test(params.query.trim()) ? params.query.trim() : undefined);

      if (directMessageId) {
        const msg = store.getMessageById(conversationId, directMessageId);
        if (!msg) {
          return {
            content: [{ type: "text" as const, text: `Message "${directMessageId}" not found.` }],
            isError: true,
            details: { resultCount: 0 },
          };
        }

        // If user passed BOTH message_id and a separate search query, filter matching lines inside the message
        if (params.message_id && params.query?.trim()) {
          return searchWithinMessage(msg, params.query.trim(), params.mode === "regex", maxChars);
        }

        const totalLen = msg.content_text.length;
        const clampedOffset = Math.min(offset, totalLen);
        const slice = sliceStartSafe(msg.content_text.slice(clampedOffset), maxChars);
        const endOffset = clampedOffset + slice.length;
        const roleLabel = msg.tool_name ? `${msg.role}/${msg.tool_name}` : msg.role;

        const lines: string[] = [
          `## Message ${msg.id} (${roleLabel}, seq ${msg.seq}, ${timeAgo(msg.timestamp)})`,
          `Showing chars ${clampedOffset}..${endOffset} of ${totalLen}`,
          "",
          slice,
        ];

        if (endOffset < totalLen) {
          lines.push(
            "",
            `... (${totalLen - endOffset} more chars remaining. Call lcm_grep(message_id="${msg.id}", offset=${endOffset}, max_chars=${maxChars}) for next page.)`,
          );
        }

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          details: { resultCount: 1, messageId: msg.id, offset: clampedOffset, endOffset, totalLen },
        };
      }

      const query = params.query?.trim() ?? "";
      if (!query) {
        return {
          content: [
            { type: "text" as const, text: "Provide either `query` or `message_id` to lcm_grep." },
          ],
          isError: true,
          details: {},
        };
      }

      const mode = (params.mode ?? "text") as "text" | "regex";
      const scope = (params.scope ?? "all") as "messages" | "summaries" | "all";
      const limit = Math.min(Math.max(1, Math.floor(params.limit ?? 20)), 100);
      let results: SearchResult[] = [];
      const searchWarnings: string[] = [];

      if (scope === "messages" || scope === "all") {
        if (mode === "regex") {
          try {
            results = store.searchMessagesRegex(conversationId, query, {
              limit,
              timeout: 5000,
              after: params.after,
              before: params.before,
              onWarning: (w) => searchWarnings.push(w),
            });
          } catch (e: any) {
            return {
              content: [{ type: "text" as const, text: e.message }],
              isError: true,
              details: {},
            };
          }
        } else {
          results = store.searchMessages(conversationId, query, {
            limit,
            after: params.after,
            before: params.before,
          });
        }
      }

      if (scope === "summaries" || scope === "all") {
        const summaryResults = store.searchSummaries(conversationId, query, limit);
        for (const s of summaryResults) {
          results.push({
            id: s.id,
            role: `summary(D${s.depth})`,
            content_text: s.text,
            timestamp: new Date(s.created_at).getTime(),
            seq: -1,
            summary_id: s.id,
            summary_depth: s.depth,
          });
        }
      }

      if (results.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No results found for "${query}".` }],
          details: { resultCount: 0 },
        };
      }

      const lines: string[] = [`Found ${results.length} results for "${query}":\n`];
      let totalOutputChars = 0;

      for (let i = 0; i < results.length; i++) {
        const r = results[i]!;
        const time = timeAgo(r.timestamp);
        const summaryRef = r.summary_id ? ` [summary: ${r.summary_id}, D${r.summary_depth}]` : "";

        if (params.full) {
          const remaining = HARD_MAX_CHARS - totalOutputChars;
          if (remaining <= 200) {
            lines.push(
              `... (${results.length - i} more results omitted; hard ${HARD_MAX_CHARS} char cap reached. Use lcm_grep(message_id="<id>", offset=0) for specific messages.)`,
            );
            break;
          }
          const sliceBudget = Math.min(maxChars, remaining);
          const body =
            r.content_text.length > sliceBudget
              ? `${sliceStartSafe(r.content_text, sliceBudget)}\n... (${r.content_text.length - sliceBudget} chars truncated; use lcm_grep(message_id="${r.id}", offset=${sliceBudget}) to continue)`
              : r.content_text;
          lines.push(`[${i + 1}] ${r.id} (${r.role}, ${time}, seq ${r.seq})${summaryRef}`);
          lines.push(body);
          lines.push("");
          totalOutputChars += body.length;
        } else {
          const snippet = extractSnippet(r.content_text, query, 240, mode === "regex");
          lines.push(`[${i + 1}] ${r.id} (${r.role}, ${time}, seq ${r.seq})${summaryRef}`);
          lines.push(`  ${snippet}`);
          lines.push("");
          totalOutputChars += snippet.length;
        }
      }

      if (!params.full && results.some((r) => r.summary_id)) {
        lines.push(`Tip: Use lcm_expand("<summary_id>") or lcm_grep(message_id="<msg_id>") to inspect full context.`);
      }
      for (const w of searchWarnings) {
        lines.push(w);
      }

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: { resultCount: results.length },
      };
    },
  });
}

function searchWithinMessage(
  msg: { id: string; role: string; tool_name: string | null; seq: number; timestamp: number; content_text: string },
  query: string,
  isRegex: boolean,
  maxChars: number,
) {
  let safeRe: ReturnType<typeof createSafeRegex> | null = null;
  let lowerQuery = "";
  if (isRegex) {
    try {
      safeRe = createSafeRegex(query, "i", 150);
    } catch (e: any) {
      return {
        content: [{ type: "text" as const, text: `Invalid regex pattern "${query}": ${e.message}` }],
        isError: true,
        details: {},
      };
    }
  } else {
    lowerQuery = query.toLowerCase();
  }

  const allLines = msg.content_text.split("\n");
  const matched: string[] = [];
  let chars = 0;
  let capped = false;
  let timedOut = false;
  let timeoutMessage = "";
  const startTime = Date.now();
  const totalBudgetMs = 2000;

  if (safeRe) {
    const BATCH_SIZE = 500;
    for (let batchStart = 0; batchStart < allLines.length && !capped; batchStart += BATCH_SIZE) {
      const remaining = totalBudgetMs - (Date.now() - startTime);
      if (remaining <= 0) {
        timedOut = true;
        timeoutMessage = `Regex search timed out after ${totalBudgetMs}ms for pattern "${query}".`;
        break;
      }

      const batch = allLines.slice(batchStart, batchStart + BATCH_SIZE);
      let hitIndices: number[] = [];
      try {
        hitIndices = safeRe.matchBatch(batch, Math.min(200, remaining));
      } catch (e: any) {
        timedOut = true;
        timeoutMessage = e?.message ?? `Regex search timed out for pattern "${query}".`;
        if (e instanceof RegexTimeoutError && e.partialHits) {
          hitIndices = e.partialHits;
        }
      }

      for (const relIdx of hitIndices) {
        const lineIdx = batchStart + relIdx;
        const line = allLines[lineIdx]!;
        const formatted = `L${lineIdx + 1}: ${line.length > 500 ? sliceStartSafe(line, 500) + "..." : line}`;
        if (chars + formatted.length > maxChars) {
          matched.push(`... (output capped at ${maxChars} chars)`);
          capped = true;
          break;
        }
        matched.push(formatted);
        chars += formatted.length + 1;
      }

      if (timedOut) break;
    }
  } else {
    for (let i = 0; i < allLines.length; i++) {
      const line = allLines[i]!;
      if (line.toLowerCase().includes(lowerQuery)) {
        const formatted = `L${i + 1}: ${line.length > 500 ? sliceStartSafe(line, 500) + "..." : line}`;
        if (chars + formatted.length > maxChars) {
          matched.push(`... (output capped at ${maxChars} chars)`);
          break;
        }
        matched.push(formatted);
        chars += formatted.length + 1;
      }
    }
  }

  if (timedOut && matched.length === 0) {
    return {
      content: [{ type: "text" as const, text: timeoutMessage }],
      isError: true,
      details: {},
    };
  }

  if (timedOut && matched.length > 0) {
    matched.push(`⚠️ ${timeoutMessage} Showing partial matches found before timeout.`);
  }

  if (matched.length === 0) {
    return {
      content: [
        { type: "text" as const, text: `No lines matching "${query}" inside message ${msg.id}.` },
      ],
      details: { resultCount: 0, messageId: msg.id },
    };
  }

  return {
    content: [
      {
        type: "text" as const,
        text: `Matches for "${query}" in message ${msg.id} (seq ${msg.seq}):\n\n${matched.join("\n")}`,
      },
    ],
    details: { resultCount: matched.length, messageId: msg.id },
  };
}

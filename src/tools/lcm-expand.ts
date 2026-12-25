/**
 * lcm_expand: Drill into compressed summary nodes to recover original messages
 * or lower-level summaries. Hard 8K token cap and cycle-safe traversal.
 */

import { Type } from "typebox";
import type { LcmStore, StoredMessage, Summary } from "../db/store.js";
import { defineTool } from "../host.js";
import { estimateTokens, sliceStartSafe, timeAgo } from "../utils.js";

const HARD_TOKEN_CEILING = 8000;
const MESSAGE_CHAR_LIMIT = 8000;

export function createLcmExpandTool(
  getStore: () => LcmStore | null,
  getConversationId: () => string | null,
) {
  return defineTool({
    name: "lcm_expand",
    label: "LCM Expand",
    description:
      "Expand a compressed summary node to see the original messages or lower-level summaries " +
      "it was created from. Use this when you need exact details that were compressed away — " +
      "specific error messages, code snippets, or the precise sequence of events.",
    promptSnippet: "Drill into compressed summaries to recover original details",
    parameters: Type.Object({
      summary_id: Type.String({ description: "The summary ID to expand" }),
      depth: Type.Optional(
        Type.Number({ description: "How many levels deep to expand (default 1, max 3)" }),
      ),
      max_tokens: Type.Optional(
        Type.Number({ description: "Token budget for expansion (default 4000, max 8000)" }),
      ),
      offset: Type.Optional(
        Type.Number({ description: "Message index offset for pagination within leaf sources (default 0)" }),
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

      // Session isolation: only expand summaries belonging to the active conversation
      const summary = store.getSummary(params.summary_id, conversationId);
      if (!summary) {
        return {
          content: [{ type: "text" as const, text: `Summary "${params.summary_id}" not found.` }],
          isError: true,
          details: {},
        };
      }

      const maxDepth = Math.max(1, Math.min(Math.floor(params.depth ?? 1), 3));
      const maxTokens = Math.max(200, Math.min(Math.floor(params.max_tokens ?? 4000), HARD_TOKEN_CEILING));
      const msgOffset = Math.max(0, Math.floor(params.offset ?? 0));

      const visited = new Set<string>();
      const result = expandNode(store, conversationId, summary, maxDepth, maxTokens, 0, msgOffset, visited);

      return {
        content: [{ type: "text" as const, text: result.text }],
        details: { nodesExpanded: result.nodesExpanded, tokensUsed: result.tokensUsed },
      };
    },
  });
}

interface ExpandResult {
  text: string;
  tokensUsed: number;
  nodesExpanded: number;
}

function expandNode(
  store: LcmStore,
  conversationId: string,
  summary: Summary,
  maxDepth: number,
  tokenBudget: number,
  currentDepth: number,
  msgOffset: number,
  visited: Set<string>,
): ExpandResult {
  if (visited.has(summary.id)) {
    return { text: `(circular reference: ${summary.id})`, tokensUsed: 0, nodesExpanded: 0 };
  }
  visited.add(summary.id);

  const sources = store.getSummarySources(summary.id);
  const range = store.getSummaryMessageRange(summary.id, summary);
  const rangeStr = range ? ` | seq ${range.from}-${range.to}` : "";

  const lines: string[] = [];
  let tokensUsed = 0;
  let nodesExpanded = 1;

  lines.push(`## Expansion of ${summary.id} (D${summary.depth}${rangeStr})`);
  lines.push(`Sources: ${sources.length} | Budget: ${tokenBudget} tokens\n`);

  tokensUsed += estimateTokens(lines.join("\n"));

  const messageSources = sources.filter((s) => s.source_type === "message");
  const summarySources = sources.filter((s) => s.source_type === "summary");

  if (messageSources.length > 0) {
    const messages = store.getMessagesByIds(messageSources.map((s) => s.source_id));
    const startIdx = Math.min(msgOffset, messages.length);
    let shownCount = 0;

    for (let i = startIdx; i < messages.length; i++) {
      const msg = messages[i]!;
      const msgText = formatMessage(msg);
      const msgTokens = estimateTokens(msgText);

      if (tokensUsed + msgTokens > tokenBudget) {
        // Never return 0 messages on a non-empty leaf: emit a budget-fitted preview with msg_id
        if (shownCount === 0) {
          const remainingTokens = Math.max(60, tokenBudget - tokensUsed - 30);
          const safeChars = Math.max(200, Math.floor(remainingTokens * 1.6));
          const partialText = formatMessage(msg, safeChars);
          lines.push(partialText);
          tokensUsed += estimateTokens(partialText);
          shownCount++;
          const remainingCount = messages.length - (i + 1);
          if (remainingCount > 0) {
            lines.push(
              `\n... (${remainingCount} more messages; call lcm_expand(summary_id="${summary.id}", offset=${i + 1}) for next page)`,
            );
          }
          break;
        }
        lines.push(
          `\n... (${messages.length - i} more messages, budget exhausted; call lcm_expand(summary_id="${summary.id}", offset=${i}) for next page)`,
        );
        break;
      }

      lines.push(msgText);
      tokensUsed += msgTokens;
      shownCount++;
    }
  }

  if (summarySources.length > 0 && currentDepth < maxDepth) {
    for (const sourceRef of summarySources) {
      if (tokensUsed >= tokenBudget) {
        lines.push("\n... (more summaries available, budget exhausted)");
        break;
      }

      const childSummary = store.getSummary(sourceRef.source_id, conversationId);
      if (!childSummary) continue;

      const remainingBudget = tokenBudget - tokensUsed;
      const childResult = expandNode(
        store,
        conversationId,
        childSummary,
        maxDepth,
        remainingBudget,
        currentDepth + 1,
        0,
        visited,
      );

      lines.push(childResult.text);
      tokensUsed += childResult.tokensUsed;
      nodesExpanded += childResult.nodesExpanded;
    }
  } else if (summarySources.length > 0) {
    for (const sourceRef of summarySources) {
      const childSummary = store.getSummary(sourceRef.source_id, conversationId);
      if (!childSummary) continue;

      const text = `### Summary ${childSummary.id} (D${childSummary.depth})\n${childSummary.text}\n`;
      const textTokens = estimateTokens(text);

      if (tokensUsed + textTokens > tokenBudget) {
        lines.push("\n... (more summaries available, budget exhausted)");
        break;
      }

      lines.push(text);
      tokensUsed += textTokens;
    }
  }

  return { text: lines.join("\n"), tokensUsed, nodesExpanded };
}

function formatMessage(msg: StoredMessage, charLimit: number = MESSAGE_CHAR_LIMIT): string {
  const time = timeAgo(msg.timestamp);
  const role = msg.tool_name ? `${msg.role}/${msg.tool_name}` : msg.role;
  const content =
    msg.content_text.length > charLimit
      ? `${sliceStartSafe(msg.content_text, charLimit)}\n... (${msg.content_text.length - charLimit} chars truncated; use lcm_grep(message_id="${msg.id}", offset=${charLimit}) to read more)`
      : msg.content_text;
  return `**[${role}]** (seq ${msg.seq}, msg_id=${msg.id}, ${time})\n${content}\n`;
}

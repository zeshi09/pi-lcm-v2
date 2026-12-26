/**
 * lcm_describe: Get high-level overview of the active DAG frontier, recent/earliest sections,
 * or detailed lineage for a specific summary ID.
 */

import { Type } from "typebox";
import type { LcmStore } from "../db/store.js";
import { defineTool, StringEnum } from "../host.js";
import { timeAgo } from "../utils.js";

function formatRange(store: LcmStore, summaryId: string): string {
  const r = store.getSummaryMessageRange(summaryId);
  if (!r) return "seq ?";
  return r.from === r.to ? `seq ${r.from}` : `seq ${r.from}-${r.to}`;
}

export function createLcmDescribeTool(
  getStore: () => LcmStore | null,
  getConversationId: () => string | null,
) {
  return defineTool({
    name: "lcm_describe",
    label: "LCM Describe",
    description:
      "Get a high-level summary of conversation history sections. Shows the active DAG frontier " +
      "of summaries, seq ranges, and lineage. Use this to understand what happened in a time range or topic.",
    promptSnippet: "Get summaries of conversation sections with DAG lineage and seq ranges",
    parameters: Type.Object({
      section: StringEnum(["overview", "recent", "earliest", "by_id"] as const, {
        description: "Which section to describe",
      }),
      summary_id: Type.Optional(
        Type.String({ description: "Specific summary ID (required for by_id mode)" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const store = getStore();
      const conversationId = getConversationId();

      if (!store || !conversationId) {
        return {
          content: [{ type: "text" as const, text: "LCM not initialized for this session." }],
          isError: true,
          details: {},
        };
      }

      const stats = store.getStats(conversationId);
      const section = params.section as "overview" | "recent" | "earliest" | "by_id";
      const branch = _ctx?.sessionManager?.getBranch?.();
      const activeBranchEntryIds =
        Array.isArray(branch) && branch.length > 0
          ? new Set(branch.map((e) => e.id).filter(Boolean))
          : undefined;

      switch (section) {
        case "overview": {
          const frontier = store.getActiveFrontierSummaries(conversationId, activeBranchEntryIds);
          const lines: string[] = [
            "## LCM Overview",
            `- Messages: ${stats.messages}`,
            `- Summaries: ${stats.summaries}`,
            `- DAG depth: ${stats.maxDepth}`,
            `- DB size: ${(stats.dbSizeBytes / 1024 / 1024).toFixed(1)} MB`,
            "",
            "### Active DAG Frontier (chronological):",
          ];

          for (const s of frontier) {
            const preview = s.text.slice(0, 100).replace(/\n/g, " ");
            const sources = store.getSummarySources(s.id);
            lines.push(
              `- **D${s.depth}** ${s.id} [${formatRange(store, s.id)}] (${sources.length} sources, ${timeAgo(new Date(s.created_at).getTime())})`,
            );
            lines.push(`  "${preview}..."`);
          }

          if (frontier.length === 0) {
            lines.push("  (no summaries yet — conversation has not been compacted)");
          }

          return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
        }

        case "recent": {
          const d0All = store.getSummariesByDepth(conversationId, 0);
          const d0Summaries = activeBranchEntryIds
            ? d0All.filter((s) => store.isSummaryOnActiveBranch(s, activeBranchEntryIds))
            : d0All;
          const recent = d0Summaries.slice(-3).reverse();
          const lines: string[] = ["## Recent Activity (last 3 leaf summaries)\n"];

          for (const s of recent) {
            lines.push(
              `### ${s.id} (D0 | ${formatRange(store, s.id)}, ${timeAgo(new Date(s.created_at).getTime())})`,
            );
            lines.push(s.text);
            lines.push("");
          }

          if (recent.length === 0) lines.push("No leaf summaries yet.");
          return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
        }

        case "earliest": {
          const d0All = store.getSummariesByDepth(conversationId, 0);
          const d0Summaries = activeBranchEntryIds
            ? d0All.filter((s) => store.isSummaryOnActiveBranch(s, activeBranchEntryIds))
            : d0All;
          const earliest = d0Summaries.slice(0, 3);
          const lines: string[] = ["## Earliest Activity (first 3 leaf summaries)\n"];

          for (const s of earliest) {
            lines.push(
              `### ${s.id} (D0 | ${formatRange(store, s.id)}, ${timeAgo(new Date(s.created_at).getTime())})`,
            );
            lines.push(s.text);
            lines.push("");
          }

          if (earliest.length === 0) lines.push("No leaf summaries yet.");
          return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
        }

        case "by_id": {
          if (!params.summary_id) {
            return {
              content: [{ type: "text" as const, text: "summary_id is required for by_id mode." }],
              isError: true,
              details: {},
            };
          }

          const summary = store.getSummary(params.summary_id, conversationId);
          if (!summary) {
            return {
              content: [{ type: "text" as const, text: `Summary "${params.summary_id}" not found.` }],
              isError: true,
              details: {},
            };
          }

          const sources = store.getSummarySources(summary.id);
          const lineage = store.getSummaryLineage(summary.id);

          const lines: string[] = [
            `## Summary: ${summary.id}`,
            `- Depth: D${summary.depth}`,
            `- Range: ${formatRange(store, summary.id)}`,
            `- Created: ${summary.created_at} (${timeAgo(new Date(summary.created_at).getTime())})`,
            `- Token estimate: ${summary.token_estimate}`,
            `- Sources: ${sources.length} (${sources.filter((s) => s.source_type === "message").length} messages, ${sources.filter((s) => s.source_type === "summary").length} summaries)`,
            "",
            "### Content",
            summary.text,
            "",
          ];

          if (lineage.length > 0) {
            lines.push("### Lineage (this summary is covered by):");
            for (const ancestor of lineage) {
              lines.push(
                `- D${ancestor.depth} ${ancestor.id} [${formatRange(store, ancestor.id)}]: "${ancestor.text.slice(0, 80).replace(/\n/g, " ")}..."`,
              );
            }
          }

          lines.push("");
          lines.push(`Use lcm_expand("${summary.id}") to see the original source content.`);

          return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
        }

        default:
          return {
            content: [
              {
                type: "text" as const,
                text: `Unknown section "${String(params.section)}". Use: overview, recent, earliest, or by_id.`,
              },
            ],
            isError: true,
            details: {},
          };
      }
    },
  });
}

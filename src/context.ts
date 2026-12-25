/**
 * Context enrichment: 100% STATIC system prompt section and tool guidelines for prompt-cache safety.
 *
 * CRITICAL: Both constants are defined at module load time and NEVER change between turns.
 * Injected via `event.systemPromptOptions.sections["lcm"]` on every run so mid-run compactions
 * never miss instructions and never invalidate provider prompt caches.
 */

export const LCM_SYSTEM_PREAMBLE = `## Lossless Context Management

This conversation uses lossless context management. Earlier messages may be
compressed into a searchable summary DAG, while full original messages remain
permanently recoverable via three tools:

- lcm_grep: Search all past messages by text (FTS5) or regex, or inspect a truncated tool output by \`message_id\` with \`offset\`/\`max_chars\` pagination
- lcm_describe: Get an overview of the active summary DAG frontier, seq ranges, and lineage
- lcm_expand: Drill into any compressed summary ID from "Summary IDs for Drill-Down" to recover original messages

Do NOT assume information is lost. Always check with these tools before saying
"I don't have that information" or "I don't remember."`;

export const LCM_TOOL_GUIDELINES: readonly string[] = [
  "Use lcm_grep when you need to find specific errors, code, or decisions from earlier in the conversation, or pass message_id with offset to inspect truncated tool outputs.",
  "Use lcm_expand with a summary ID from the Summary IDs for Drill-Down section to recover full original messages.",
  "Use lcm_describe to inspect the active summary DAG frontier and seq ranges.",
];

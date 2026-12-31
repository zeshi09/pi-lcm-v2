# Changelog

All notable changes to `pi-lcm-v2` are documented in this file.

## [0.2.6] — 2026-12-31

### Improved
- **Token-based tail chunk merging & rebalancing**: `chunkMessages()` now merges or rebalances any small residual tail (`<= 45%` of `leafChunkTokens`, regardless of message count) into the previous chunk within 20% slack (respecting `maxSafeChunkTokens`) or splits the final two chunks evenly, avoiding wasteful extra `D0` LLM calls on 3–5 message tails.
- **Active-frontier-first Drill-Down budget**: `assembleSummary()` now reserves guaranteed Phase 1 `### Summary IDs for Drill-Down` tokens strictly for active frontier nodes (preventing already-consumed `D0`/`D1` nodes from stealing narrative budget), and caps optional Phase 4 consumed nodes at 8 lines / 350 tokens.

## [0.2.5] — 2026-12-26

### Fixed
- **Pi `role: "system"` checkpoint isolation**: transcript system-prompt/tool-loadout checkpoints (`role: "system"`) are no longer persisted as empty messages in SQLite, and `isCutIndexSafe` now scans past `system` checkpoints so `firstKeptEntryId` can never leave an orphaned `toolResult` after Pi strips `system` entries in `buildContextEntries()`.
- **`### Current Task` `/goal` & `/sisyphus` unwrapping + Unicode token budget**: unwraps `[GOAL CONFIRMATION ...]` prompts to extract only the clean `<goal_topic>` (preventing drafting-only `"Do NOT start substantive work yet"` prohibitions from leaking into mid-execution compactions), and enforces the 600-token `taskBudget` accurately on Cyrillic/CJK text.
- **`/tree` lifecycle & branch filtering**: added `session_tree` listener to reset stale `AutoCompactController` hysteresis/watermarks, immediately sync `BranchSummaryEntry` rows, and update footer status; `lcm_describe` (`overview`, `recent`, `earliest`) and `/lcm tree` now filter out summaries from abandoned `/tree` branches.
- **`/lcm-settings` Scope UX & override indicator**: toggling `Scope` (`Global ↔ Project`) no longer writes `.pi/settings.json` prematurely before a setting is modified, highlights an active `[.pi override]` when viewing `Global` in a project with `.pi/settings.json`, and uses `visibleWidth` from `@earendil-works/pi-tui` for wide-Unicode border alignment.
- **Pi 1.10+ `context_edit` synchronization & per-instance DB ownership**: `syncBranchEntries` now applies `context_edit` replacements and `null` omissions across both full and incremental syncs (updating `messages` and `messages_fts` without `dedup_hash` collisions), and `DbConnectionManager` isolates SQLite connections per extension instance.

### Improved
- **Incremental leaf persistence & tail chunk balancing**: `leafPass` commits completed contiguous `D0` chunks to SQLite immediately as each chunk finishes (preserving completed chunks on abort without noisy failure warnings and seamlessly resuming remaining tails), merges or rebalances 1–2 message trailing chunks to avoid wasteful single-message `D0` calls, and tightens `D0`/`D1` summary word caps (`650`/`750` words max).
- **Search & metadata**: `searchSummaries` (`lcm_grep` with `scope: "all" | "summaries"`) now supports non-contiguous multi-word ASCII and Unicode/Cyrillic queries, and mutations advance `conversations.updated_at`.
- **Documentation**: documented `thinkingLevelMap` and `compat.thinkingFormat` in `README.md` for disabling reasoning overhead during summarization on local `openai-completions` servers (`llama.cpp`, `vLLM`, `Strata`).

## [0.2.4] — 2026-12-26

### Fixed
- `### Current Task` is now emitted only when the latest active user prompt on the branch was actually cut off (`lastUserIdx < cutIdx`), preventing an older completed prompt from resurfacing when `firstKeptEntryId` lands mid-previous-turn while the active prompt is already kept verbatim in the tail.

## [0.2.3] — 2026-12-26

### Changed
- Increased default `summarizerMaxTokens` from `4096` to `8192` (with protective retry up to `16384`) for extra headroom on local and cloud thinking models.

## [0.2.2] — 2026-12-26

### Improved
- Footer status label changed from `18m 0s` (easily mistaken for elapsed time) to `LCM: 18msg/0sum`, and settings header badge updated to match (`18msg/0sum D0`).
- Added full `/lcm-settings` reference table and npm installation instructions to `README.md`.

## [0.2.1] — 2026-12-26

### Improved
- `/lcm-settings` TUI overlay: rounded box border (`╭─...─╯`), opaque full-width padding, stats badge in header, fixed bottom description bar (no height jump), and human-readable range hints (`0–500K`, `0–95%`).
- Added argument autocomplete (`getArgumentCompletions`) for `/lcm` subcommands (`stats`, `tree`, `compact`, `settings`, `help`).

## [0.2.0] — 2026-12-25

### Added
- Built-in boundary auto-compaction (`turn_end` + `agent_before_settle`) using `min(autoCompactTokens, optional %, contextWindow - reserveTokens)` with `findCutPoint`, 3-check `firstKeptEntryId` validation, feasibility floor, and token hysteresis.
- Role-aware smart prompt serialization (`prompts.ts`): preserves `user` and `assistant` messages up to 64 KB; applies line-aware `head + tail` truncation with `msg_id` markers to `toolResult` / `bashExecution` > 14 KB and giant `toolCall` arguments.
- Privacy-first summarizer (`summarizer.ts`): `compactionModels: []` default (session model only), `ctx.modelRegistry.streamSimple` support for keyless local providers, `clampThinkingLevel` minimal thinking, `summarizerMaxTokens: 4096`, and protective single retry up to `8192` on `length` / empty-after-thinking responses.
- Active DAG frontier assembly in `assembler.ts` with guaranteed reserved token budget for `### Summary IDs for Drill-Down` (`id`, `D<depth>`, `seq` range, short topic) and `### Current Task` on split turns.
- Paginated `lcm_grep(message_id, offset, max_chars)` inspection with hard 32K char ceiling and search-within-message support.
- Schema V3 migration: `UNIQUE(conversation_id, entry_id)`, full SHA-256 `dedup_hash` with `toolCallId`, and `AFTER UPDATE OF content_text` FTS5 trigger.

### Changed
- Migrated SQLite layer from native `better-sqlite3` to Node.js built-in `node:sqlite` (`DatabaseSync` + FTS5) — zero runtime npm dependencies.
- Updated host imports and `peerDependencies` to `@earendil-works/*` and `typebox` per `pi.dev`.
- Static `LCM_SYSTEM_PREAMBLE` injected via `event.systemPromptOptions.sections["lcm"]` for 100% prompt-cache stability.
- Raised default `leafChunkTokens` to `24000` and set default `leafPassConcurrency` to `1`.

# Changelog

All notable changes to `pi-lcm-v2` are documented in this file.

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

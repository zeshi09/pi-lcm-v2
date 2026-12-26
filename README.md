# pi-lcm-v2

**Lossless Context Management v2 for Pi** — hierarchical DAG summarization backed by Node.js built-in `node:sqlite` + FTS5, with zero runtime npm dependencies, built-in boundary auto-compaction, and privacy-first local/cloud summarization.

> Based on [pi-lcm](https://github.com/codexstar69/pi-lcm) by `codexstar69` (MIT License).

## Key Improvements in v2

1. **Zero native dependencies (`node:sqlite` + FTS5)** — Replaces `better-sqlite3` with Node.js built-in `node:sqlite` (`DatabaseSync`, Node `>=22.19.0`). `pi install` produces zero `node-gyp` / `install-scripts` warnings.
2. **Built-in boundary auto-compaction** — Triggers at `min(autoCompactTokens, optional %, contextWindow - reserveTokens)` (default `140000` tokens) on clean `turn_end` and `agent_before_settle` boundaries using Pi's `CompactionEntryDraft` (without aborting multi-turn loops), with strict `firstKeptEntryId` validation and token hysteresis against compaction loops.
3. **Smart prompt serialization (no blind 2,000-char cut)** — User and assistant messages are preserved intact (up to 64 KB safety ceiling); giant `toolResult` / `bashExecution` outputs (`> 14 KB`) use line-aware `head + tail` with explicit `msg_id` markers pointing to paginated `lcm_grep(message_id, offset, max_chars)`.
4. **Fast & private summarization** — Defaults to `compactionModels: []` (strictly uses the current session model/route; external models are opt-in only), `leafChunkTokens: 24000`, `leafPassConcurrency: 1`, minimal thinking/reasoning via `clampThinkingLevel`, `summarizerMaxTokens: 8192`, and a single protective retry up to `16384` if a thinking model exhausts tokens before emitting summary text.
   - *Note on virtual router models:* if your active session model is a Pi virtual router model, `streamSimple` follows that model's configured routing.
5. **Active DAG frontier + guaranteed Drill-Down budget** — `assembler.ts` builds narrative from all unconsumed frontier nodes across depths (no missing history before D1 condensation) and reserves a guaranteed token budget for `### Summary IDs for Drill-Down` (`id`, `D<depth>`, `seq from–to`, short topic) so the model can always call `lcm_expand(id)`.
6. **Lossless V3 deduplication** — Primary dedup by `entry_id` + full SHA-256 `dedup_hash` including `toolCallId` so parallel `toolResult` calls in the same millisecond are never dropped. Automatic V2 → V3 migration preserves existing `~/.pi/agent/lcm` databases.

## Install

```bash
# Install from npm
pi install npm:pi-lcm-v2

# Or try directly from a local checkout
pi -e /path/to/pi-lcm-v2/index.ts
```

> Do not enable both `pi-lcm` v1 and `pi-lcm-v2` simultaneously (both share the `"lcm"` settings key and `~/.pi/agent/lcm` database directory for seamless drop-in migration).

## Configuration (`settings.json` under `"lcm"`)

```json
{
  "lcm": {
    "enabled": true,
    "autoCompactEnabled": true,
    "autoCompactTokens": 140000,
    "autoCompactPercent": 0,
    "leafChunkTokens": 24000,
    "leafPassConcurrency": 1,
    "summarizerMaxTokens": 8192,
    "toolResultMaxChars": 14336,
    "userAssistantMaxChars": 65536,
    "compactionModels": [],
    "condensationThreshold": 6,
    "maxDepth": 5,
    "maxSummaryTokens": 8000,
    "minMessagesForCompaction": 10,
    "debugMode": false
  }
}
```

### Settings Reference (`/lcm-settings`)

| TUI Label | `settings.json` key | Default | Description |
| :--- | :--- | :--- | :--- |
| **Scope** | *(panel only)* | `Global` | Save target: global (`~/.pi/agent/settings.json`) or project (`.pi/settings.json` for trusted projects). Displays `[.pi override]` on `Global` when a project `.pi/settings.json` is active. |
| **Enabled** | `enabled` | `true` | Enable or completely disable LCM. |
| **Auto Compact** | `autoCompactEnabled` | `true` | Built-in boundary auto-compaction on `turn_end` / `agent_before_settle`. |
| **Auto Tokens** | `autoCompactTokens` | `140000` | Fixed token threshold for auto-compaction (`0` = off). Keeps context compact on both 256K and 1M models. |
| **Auto %** | `autoCompactPercent` | `0` (`Off`) | Optional % of `contextWindow` (`0` = off). Effective threshold is `min(autoCompactTokens, autoCompactPercent * window, window - reserveTokens)`. |
| **Chunk Size** | `leafChunkTokens` | `24000` | Target tokens per leaf (`D0`) summarization chunk. Larger chunks = fewer LLM calls. |
| **Workers** | `leafPassConcurrency` | `1` | Parallel leaf summarization workers (`1` is ideal for local GPUs; `2–4` for cloud APIs). |
| **Sum MaxTok** | `summarizerMaxTokens` | `8192` | Max output tokens per summarizer call (includes headroom for thinking models, with a single protective retry up to `16384`). |
| **Condense At** | `condensationThreshold` | `6` | Number of unconsumed summaries at one depth before condensing into the next depth (`D0 → D1 → D2…`). |
| **Max Depth** | `maxDepth` | `5` | Maximum DAG hierarchy depth (`D0..D5`). |
| **Summary Cap** | `maxSummaryTokens` | `8000` | Token budget for the assembled compaction summary injected into Pi context (including reserved `Summary IDs for Drill-Down`). |
| **Min Msgs** | `minMessagesForCompaction` | `10` | Minimum uncompacted messages before cut point to trigger DAG compaction (large `toolResult`s can still trigger via token threshold). |
| **Debug** | `debugMode` | `false` | Verbose notifications and diagnostics. |
| *(JSON only)* | `compactionModels` | `[]` | Optional explicit summarizer model fallback chain (`[]` = strictly active session model, zero external leaks). |
| *(JSON only)* | `toolResultMaxChars` | `14336` | Smart `head + tail` truncation threshold (in chars) for giant `toolResult` / `bashExecution` payloads. |
| *(JSON only)* | `userAssistantMaxChars` | `65536` | Safety ceiling (in chars) for `user` / `assistant` messages in summarizer prompts. |

Environment overrides: `LCM_ENABLED`, `LCM_DB_DIR`, `LCM_AUTO_COMPACT`, `LCM_AUTO_COMPACT_TOKENS`, `LCM_AUTO_COMPACT_PERCENT`, `LCM_RESERVE_TOKENS`, `LCM_LEAF_CHUNK_TOKENS`, `LCM_LEAF_CONCURRENCY`, `LCM_SUMMARIZER_MAX_TOKENS`, `LCM_TOOL_RESULT_MAX_CHARS`, `LCM_USER_ASSISTANT_MAX_CHARS`, `LCM_COMPACTION_MODELS`, `LCM_CONDENSATION_THRESHOLD`, `LCM_MAX_DEPTH`, `LCM_MAX_SUMMARY_TOKENS`, `LCM_MIN_MESSAGES`, `LCM_DEBUG`.

### Local `openai-completions` Thinking Models (`llama.cpp`, `vLLM`, `Strata`)

`pi-lcm-v2` calls `clampThinkingLevel(model, "off")` during summarization and intentionally avoids sending non-standard `reasoning_effort: "minimal"` values to arbitrary `openai-completions` endpoints (which can return `400 Bad Request` on strict servers).

On custom `openai-completions` providers with `reasoning: true`, Pi only emits an explicit off-signal if your model entry in `~/.pi/agent/models.json` declares how that server disables thinking — otherwise the server's chat template may still spend ~50% of summarization output tokens on reasoning:

```json
{
  "id": "your-local-thinking-model",
  "reasoning": true,
  "contextWindow": 262144,
  "thinkingLevelMap": {
    "off": "none"
  }
}
```

Or, for Qwen3 / Jinja `chat_template_kwargs` servers (`llama.cpp` / `vLLM` / `SGLang`):

```json
{
  "id": "your-qwen3-model",
  "reasoning": true,
  "contextWindow": 262144,
  "compat": {
    "thinkingFormat": "qwen-chat-template"
  }
}
```

## Commands & Agent Tools

- `/lcm stats` — Messages, summaries, DAG depth, DB size, active threshold, and summarizer model
- `/lcm tree` — Visualize the summary DAG with `seq` ranges
- `/lcm compact` — Trigger manual compaction
- `/lcm settings` / `/lcm-settings` — Interactive TUI settings overlay
- Tools: `lcm_grep` (FTS5/regex + paginated `message_id` lookup), `lcm_describe`, `lcm_expand`

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT. See [LICENSE](LICENSE).

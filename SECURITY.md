# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities via GitHub Issues or Security Advisories at:
https://github.com/zeshi09/pi-lcm-v2/security/advisories

## Security Controls in `pi-lcm-v2`

- **Privacy-first summarization**: `compactionModels` defaults to `[]` (strictly the active session model; no external cloud calls unless explicitly opted in).
- **Database file permissions**: DB directory is created with `0o700`, DB file with `0o600`.
- **Path traversal validation**: `LCM_DB_DIR` rejects `..` path segments prior to path normalization.
- **Project trust boundary**: project-local `.pi/settings.json` is never read or written for untrusted projects (`ctx.isProjectTrusted()`).
- **Prompt injection mitigation**: XML-fenced `<conversation_chunk>` and `<source_summaries>` tags with closing-tag escaping.
- **Search safety**: FTS5 query token quoting prevents syntax injection; regex search executes inside an isolated `node:vm` context with V8 hard execution timeouts to interrupt catastrophic backtracking (ReDoS).

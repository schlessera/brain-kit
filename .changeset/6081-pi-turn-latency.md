---
"@schlessera/brain-backend-pi": patch
---

Reduce Pi worker cold-start, resumed-turn transcript persistence, bridge tool schema generation, and per-tool-call overhead while keeping provider-facing history, package guards, and live safety/taint fences unchanged (#6081):

- Lazy-load `@schlessera/brain` on first brain tool call and deduplicate concurrent `ensureContext()` initialization.
- Run session resource loading and `ModelRuntime.create` concurrently with offline/targeted model refresh, skip TUI themes and prompt templates, and eliminate redundant package resolution while preserving missing-package refusals.
- Memoize static bridge tool JSON schema generation and eliminate redundant bridge tool list construction on worker boot and RPC dispatch.
- Seed resumed-turn incremental transcript state in the worker and receipt persister so the first new message appends via `transcript_append` instead of rewriting the full session file, and serialize worker `init` payloads once.
- Cache compiled command policies and resolved git remote targets per turn while always re-reading live taint and safety state on every fence, hoist static tool availability tables, and cache unchanged `web-search.json` reads.

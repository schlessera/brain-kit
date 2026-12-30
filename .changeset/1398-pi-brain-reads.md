---
"@schlessera/brain-backend-pi": minor
---

Pi's `brain_search`, `brain_context`, `brain_read` parts and `brain_read_many` now run core's own `brain` CLI and `brain mcp` as child processes instead of unsupported in-process helpers. The brain's `brain.config.ts` therefore runs under `BRAIN_UI_EXEC_WRAPPER` with the filtered tool environment, a turn's abort stops a running brain read, and no read outlives its turn. Tool names, inputs and results are unchanged, with these edges: a context block can now also warn about a stale index or an invalid config; context asks for a reindex when the index was built by an older schema; an invalid `brain.config` is an error for document parts and `brain_read_many` too; and a limit that is not a positive whole number is refused. `ENV_VARS` and `DYNAMIC_ENV_READS` no longer list `GEMINI_API_KEY` and `embeddings.apiKeyEnv`: core, not this package, reads them.

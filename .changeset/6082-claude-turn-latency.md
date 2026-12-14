---
"@schlessera/brain-backend-claude": patch
---

Eliminate avoidable per-turn and per-tool hot-path latency in the Claude backend (#6082):

- Deduplicate outward `git remote get-url` resolutions across parallel `PreToolUse` hooks and `canUseTool` using a per-turn cache validated synchronously against live taint/safety and the exact bytes of `.git/config`, skip `prepareOutwardPlan` where only outward action classification is needed, precompile `MUTATING_TOOL_MATCHER`, and cache `plan.readPaths` mount resolution once per turn.
- Avoid full-file SHA-256 reads in `finishNativeFile` when a native write is staged or `tool_response` already supplies the written content, retaining exact key resolution and fallback hashing.
- Memoize static Zod-to-JSON-Schema conversions for the in-process `brain-ui` MCP server and hoist static application schemas so `observeTools` stays byte-identical without rebuilding ~50 schemas per turn.
- Remove the discarded first `buildAppend` call on interactive turns, avoid cloning usage models on `message_start` in non-autonomous `StreamAdapter`, and decompress/verify each archived transcript file once in `restoreArchivedSession`.
- Run `brainTools.close()` and `worker.finish()` concurrently in `finishWorker` while preserving `#4325 F26` prompt-context acknowledgement, and eliminate duplicate synchronous reads/hashes of the saved transcript in `worker-state.ts`.

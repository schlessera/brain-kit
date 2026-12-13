---
"@schlessera/brain-ui-server": patch
---

Reduce per-turn `synchronous=FULL` write-worker amplification in `ui-server` while preserving FULL durability on the write worker (#6083):

- Coalesce intermediate non-terminal `writeLifecycle` updates on off-loop write workers while keeping immediate `acceptedAt` persistence for orphan recovery, flushed terminal `finish` / `idleEmittedAt` commits, and unchanged synchronous visibility on in-memory stores.
- Compute and persist admission warning crossings inside `budgets.begin()` in one transaction instead of issuing a second `budgets.warnings()` write-worker commit and duplicate receipt scan.
- Restrict `pricing()` `statSync` checks in `activity/store-writes.ts` to rollup-capable procedures, pass `sessionId` directly to root `startSpan` on `session_info`, batch `tool_result` (`endSpan` + `tool_output`) into `completeToolSpan`, and batch `recorder.finish()` (`endSpan` + `cascadeClose` + `rollupRun`) into `finishRun`.
- Skip no-op `writer-gate` `retainFolders` commits when ownership and active peer plans are already covered, and commit governed admission records (policy, provider exposures/lineage, and protected-path manifest) atomically in one `governed-turn-writes.admitRecords` transaction.
- Add a synchronous `isIdle()` fast-path in `afterHolds` so idle bridge tool calls skip `waitWhile` timers and `setImmediate` while still waiting whenever a hold or pending journal work exists.
- Reuse provider metadata resolved during turn routing in `resolveRunBilling` and skip redundant cleanup calls in `teardownTurn` already completed by `executeTurn`.

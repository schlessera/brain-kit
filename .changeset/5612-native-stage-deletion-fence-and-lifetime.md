---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": minor
---

A native stage's retried deletion now stops with its app as well as with the process, and its failures reach the owner (#5612).

- The deletion's retry belongs to the app whose native manager the stage came from. Disposing that app stops its retries. Another app in the same process keeps its own.
- Once the deletion stops, at shutdown or at disposal, no attempt starts. An attempt whose deletion the manager is already performing finishes it. It records nothing afterwards and releases neither the stage's output-staging capacity nor its checkpoint reference. The app's native lease owner, or the next start's owner recovery, settles the stage.
- A failure the host could not write to its log is written again at its next failure, instead of never.
- A failed deletion is no longer recorded only on the host's log, which a redeploy can discard. Authenticated status shows it as `journalCleanup.lastFailure`, with `kind: "native_stage_deletion_retry"` and `scope: "native_stage"`, and Activity keeps a `native_stage_deletion` receipt in the run `native-stage:<stage>` for each distinct cause of a failure and for the deletion that succeeds after one. Neither carries the failure's message or a path. A write that fails is logged once on the host and made again, without repeating the part that landed, at that cause's next failure, and never holds up the retries.

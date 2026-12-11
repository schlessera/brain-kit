---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

A native stage's retried deletion now stops with its app as well as with the process (#5612).

- The deletion's retry belongs to the app whose native manager the stage came from. Disposing that app stops its retries. Another app in the same process keeps its own.
- Once the deletion stops, at shutdown or at disposal, no attempt starts. An attempt whose deletion the manager is already performing finishes it. It records nothing afterwards and releases neither the stage's output-staging capacity nor its checkpoint reference. The app's native lease owner, or the next start's owner recovery, settles the stage.
- A failure the host could not write to its log is written again at its next failure, instead of never.

---
"@schlessera/brain-ui-backend-claude": patch
"@schlessera/brain-ui-sdk": minor
---

A failure while the prompt is prepared no longer reaches the SDK input stream, which answers it by aborting the turn. The turn ends as an error that names the storage failure, no prompt is released and the stored context stays unchanged. The host's notes are now queued in the same write as the turn that carries them (prepare gains the optional queue).

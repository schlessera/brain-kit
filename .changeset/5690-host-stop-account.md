---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-ui-react": minor
---

A turn the host stopped, the owner cancelled or the host relay refused no longer reads to the model or the owner as "the user doesn't want this" or "Failed to authenticate" (#5690).

- A model request refused because its turn had already ended is recorded `cancelled` with `turn_cancelled` and answered with the 499 `Inference request cancelled` body, never `safety_changed`. A real change of safety, authority, policy or scope during a live turn still records `safety_changed`.
- A tool whose result is the host relay's refusal (WebFetch's own model call, say) carries `tool_result.hostRefusal`, the host's account, and its tool card shows it. It is set only when the turn's relay recorded a refusal while the call was in progress, never from the result text alone. The text the runtime received is unchanged.
- After such a turn, or one the host's time limit ended (#6426), the chat's next turn carries one owned new-tail line, `previousTurn: …`, worded by cause: a host stop or refusal names the cause and the interrupted calls and says the owner did not refuse those calls and no credential failed; the owner's cancel says "The owner stopped the previous turn. Do not resume the interrupted calls unless asked." It is delivered once and stripped on replay by ownership; a still-pending earlier stop's note that the turn since may not have delivered rides beside it as a numbered `earlierTurn1: …` line (up to three, oldest first) under its own identity, which the owned store skips once delivered. The store `sessionPromptContext` returns gains `queueNote(key, text, id?)` for it: an acknowledgement clears only the notes its turn carried, and a note whose `id` was already delivered is not queued again.

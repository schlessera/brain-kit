---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-server": minor
---

**A relay's stop stays conservative while requests overlap, pi binds the relay's own stop, and replay keeps what the live turn bound (#5612).**

- Neither installed runtime reports an identity of the attempt with a broken connection, so the relay's stop is still bound to a lost connection by order. The relay now marks its `forwarded` and `failed` events `overlapped` when another forwarded answer streamed beside them, and the shared refusal evidence makes such a failure bind nothing: while two forwarded answers stream at once, a lost connection keeps the provider's class, and each overlapping failure keeps the next failure without an identity ambiguous until one spends it, so an unrelated failure no longer clears the ambiguity a pending failure relies on.
- A pi turn whose failure is a socket closed mid-answer (the installed pi-ai providers' words, under Bun, for a stream broken after its headers) is `host_refused` with the stop's cause when its relay stopped that stream; a stream that broke upstream keeps the provider's class.
- Replay shows a failure the live turn bound as the host's refusal as it showed it, from the host's record of that answer: a stop the runtime reported as a lost connection or closed socket, a refusal a failing `apiKeyHelper` reworded, and a refusal whose cause its text does not keep. Claude replay reads that `apiKeyHelper` wording as an `unknown` failure rather than as answer text.
- A failure record that exists but cannot be read, or records that cannot be read at all, no longer let replay claim the host refused from the text alone: such an answer replays as an `unknown` failure until a read succeeds.

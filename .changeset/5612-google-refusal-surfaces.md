---
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-sdk": minor
---

**A pi turn the host inference relay refused says so, as a Claude turn does (#5612).**

- A pi turn whose model request the host inference relay refused, as the turn's relay observed it, now fails `host_refused`, with the status the relay refused with (or the one pi's text names) and the message Claude's refusal uses: "The host refused this model request." followed by the reviewed sentence for its reason, such as a chat that holds Google results, or the host cause it names. It no longer fails `unknown` with the relay's 403 text. A provider's text that carries the relay's refusal body with no observed refusal keeps the provider's handling; a replayed pi failure, which keeps only the text, still reads it as `host_refused` and names no cause.
- `@schlessera/brain-ui-sdk/server` adds `hostRefusalMessage(reason)`, `@experimental` backend toolkit until 1.0: the message of a `host_refused` failure both backends share.

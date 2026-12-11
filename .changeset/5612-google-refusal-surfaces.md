---
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-sdk": minor
---

**Google refusals say why on every surface, and a chat that holds Google results keeps no backend text in the host log or a live conversation's receipt (#5612).**

- A pi turn whose model request the host inference relay refused, as the turn's relay observed it, now fails `host_refused`, with the status the relay refused with (or the one pi's text names) and the message Claude's refusal uses: "The host refused this model request." followed by the reviewed sentence for a refusal because the chat holds Google results, or the host cause it names. It no longer fails `unknown` with the relay's 403 text. A provider's text that carries the relay's refusal body with no observed refusal keeps the provider's handling; a replayed pi failure, which keeps only the text, still reads it as `host_refused` and names no cause.
- A refusal the relay answered before its Google audit line settled (`recording: "unsettled"`) is logged by either backend at WARN, once per refusal reason and turn, the relay of pi's lent web model included, naming only the reason's code and that the audit line may be missing.
- A turn no relay carries, refused because its chat holds Google results, tells the client why in the same reviewed sentence and no longer names the refusal's reason code.
- The `training_unconfirmed` sentence now also says what to do when a typed conversation shows no warning: the results may come from an account no confirmation can cover, so continue in a new chat.
- In a chat that holds Google results (a mark that cannot be read counts as one), the host log keeps no failure text: its "turn failed" record of a failed turn, whatever ended it, of a follow-up the backend refused and of a resume whose chat could not be loaded, and its "session resume" record, keep their code and outcome and no message. A live conversation's work receipt (and the failed result returned to its voice provider) keeps, for a rejected backend start, only the failure's class from the host's fixed list, or no class, and for a turn that ended on only an error frame only that the runtime reported an error; never the backend's text. Other chats keep the message.
- `@schlessera/brain-ui-sdk/server` adds `hostRefusalMessage(reason)`, `@experimental` backend toolkit until 1.0: the message of a `host_refused` failure both backends share.

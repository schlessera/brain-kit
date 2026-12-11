---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
---

**Claude's host refusals need the relay's own evidence, a routing failure keeps no backend text in a chat that holds Google results, and the lent web model's admission refusal ends with its request (#5612).**

- A live Claude turn now fails `host_refused` only when the turn's own inference relay observed a refusal, as pi's turns already do. A provider's text that carries the relay's refusal body or one of its fixed messages, with no refusal the relay observed, keeps the provider's handling: an authentication failure is reported, and recorded, as one. A restricted autonomous turn's relay reports its refusals the same way. A replayed failure, which keeps only the text, still reads it as `host_refused`.
- In a chat that holds Google results (a mark that cannot be read counts as one), a failure to route the request to its backend keeps no failure text in the host log, no text but the failure's class on the host work receipt, and only the fixed reason in Activity. The same holds for a live conversation's request whose chat message fails before any turn. The client that sent the request is still told; other chats keep the message.
- A refusal at admission of a request from the model lent to pi's web search now waits for its Google audit line no longer than that request, as the turn's own requests do, and its relay reports one answered before that line settled (`recording: "unsettled"`), which pi logs at WARN.

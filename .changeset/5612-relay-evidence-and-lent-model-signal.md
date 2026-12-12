---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
---

A live Claude turn now fails `host_refused` only when the turn's own inference relay observed a refusal, as pi's turns do (#5612). A provider's text that carries the relay's refusal body or one of its fixed messages, with no refusal the relay observed, keeps the provider's handling: an authentication failure is reported, and recorded, as one. A restricted autonomous turn's relay reports its refusals the same way. A replayed failure, which keeps only the text, still reads it as `host_refused`.

---
"@schlessera/brain-ui-sdk": patch
---

Retry a lost foreground connection after 150 ms once the server has spoken. Rapid repeated drops back off exponentially until a connection stays up for a second after its first valid frame.

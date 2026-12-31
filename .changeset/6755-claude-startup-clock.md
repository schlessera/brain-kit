---
"@schlessera/brain-backend-claude": patch
---

Keep the SDK handshake clock local to the Claude backend during tests. The production prompt gate retains its five-second deadline.

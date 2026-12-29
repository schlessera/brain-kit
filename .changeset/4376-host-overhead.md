---
"@schlessera/brain-ui-backend-claude": patch
---

The marker protects resuming a session, so history no longer validates it. An empty marker from an interrupted first write stays refused by name on resume and is never repaired: it cannot say which append it was written for.

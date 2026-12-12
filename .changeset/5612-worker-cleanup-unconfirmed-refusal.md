---
"@schlessera/brain-host-runtime": patch
---

A worker termination or cleanup that fails before it can confirm the worker's end (an unreadable or malformed cleanup receipt, or a lost supervisor identity) is now refused as cleanup unconfirmed, so the launch keeps its live view's hold, its reservations and its output stage until a later cleanup confirms it (#5612).

---
"@schlessera/brain": patch
---

`brain google --help` now says that `approvals` and `writes` read `BRAIN_GOOGLE_LEDGER`, and nothing else, without changing it (#5599). The behaviour is unchanged: both have opened the ledger read-only since earlier #5599 parts.

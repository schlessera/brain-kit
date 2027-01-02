---
"@schlessera/brain": minor
---

`brain google disconnect` now empties exactly the ledger it records as emptied, even when a link in `BRAIN_GOOGLE_LEDGER` changes while the grant is being revoked. A `BRAIN_GOOGLE_LEDGER` that is relative or inside the brain is refused with `ledger_unavailable` before anything changes. It used to leave a disconnect that later connects refused to end.

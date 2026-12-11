---
"@schlessera/brain": patch
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

**A Google ledger that fails to close keeps the outcome of the operation it ran, a draft's undo is never offered under another fingerprint, and a Google disconnect no longer waits for audit lines on their way (#5604).**

- When the Google ledger fails to close after an operation whose work committed, that operation answers its own result, and the failure is reported: in the host log on the server, on stderr for `brain google`. A send whose digest was recorded as sent answers its success instead of `outcome_unknown/digest_confirmation_failed`, and a standalone write whose settlement committed answers its success whether or not later closes fail too. Work that fails before its commit still answers its own failure.
- A Gmail draft write whose confirmation committed another result before its reply was lost no longer stays `confirmed`: its record becomes `unknown` with the draft's id kept unverified, as a prepared one does, so its undo is never offered under a fingerprint the write did not leave.
- A model request refused at its admission because its chat holds Google results names the audit writer's generation on its `google_call` line, so a line written before a disconnect's purge that lands after it is refused, as a call's own line is; one written after the purge is kept.
- A Google disconnect no longer waits up to 30 seconds for `google_call` lines already on their way when its purge began, nor empties the audit store a second time: the store refuses each of those lines whenever it lands.

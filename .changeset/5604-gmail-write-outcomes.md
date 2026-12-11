---
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
"@schlessera/brain-common": patch
---

**Gmail writes keep the outcome they reached: a draft write Google refused outright leaves no record in its way, a modify that stopped keeps exactly the undo it earned, and a disconnected write records nothing more (#5604).**

- A draft create or update Google refuses outright, a 403 or a 401, cannot have happened: its prepared undo record is withdrawn instead of kept unknown. A refused update therefore no longer hides the draft's last confirmed fingerprint, and the same update, tried again, is classed as it was before. A timeout, a lost connection, a 5xx or any other failure after the request left still keeps the record unknown.
- A modify that changed some messages, stopped at a failed call and then could not store its narrowed undo record keeps it unknown with exactly the messages it changed and its own unknown messages, on the host and in `brain google`: a message never sent no longer reads unknown, and the undo of every message Google confirmed stays on record.
- A write whose confirmation was lost reads its record back as confirmed only when the record keeps this write's own draft id and fingerprint; any other reads as unknown.
- `brain google` reads a write's record back when the ledger fails to close after the settlement committed: a confirmed record with the write's own result answers the write's success, and a stopped write's settled record answers its own refusal. Only a read-back that finds no record proves it missing; when the read-back itself fails, a record whose settlement already committed keeps it, a confirmed one its undo, although the answer says the record could not be kept.
- Once the disconnect fence takes a Gmail write, the host records nothing more of it, also when its turn ended first: no decision receipt, refusal included, and no mark or confirmation of its undo record, a delayed retry's included. Withdrawing an undo record nothing can need only deletes, so it still runs.
- The Google audit contract says which ids a write's `google_call` line carries: its `target`, the draft's id for a draft update or send.

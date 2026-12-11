---
"@schlessera/brain": minor
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

**`brain google writes` lists the CLI's standalone Gmail writes, and nothing replaces or edits a Gmail undo record that reads two ways or none (#5599, #5604).**

- `brain google writes [--json]` lists the standalone writes `BRAIN_GOOGLE_LEDGER` keeps for this brain, oldest first: each one's id, operation, account, state, creation and expiry, and, for one the next write set aside, why and when (`set_aside`). A row whose record does not read one way, or that stores an operation, state, set-aside cause or time the ledger never writes, is listed with `readable: false`, never skipped. It reads only the ledger: a missing one lists nothing and is not created; an unset one refuses `ledger_unset`, and one that cannot be opened `ledger_unavailable`. `brain google status` still does not open the ledger.
- A record that names a key twice (`JSON.parse` keeps the last, SQLite the first) or does not read at all is now kept as stored by every path that would replace or edit it, a supplied replacement included. The host's confirmation and narrowing of a write refuse it, leaving it prepared for the write's unknown marking or host start, and its unknown markings change only the row's state. The CLI's settlement, a narrowed inverse included, leaves it prepared, and the next write sets it aside.
- An unknown marking that keeps the record changes only the state, so a record the table's checks refuse, one that is not JSON, is marked unknown at once instead of failing until host start.
- An undo whose settlement fails on its own record logs it once and is not retried; host start sets it aside. Any other failure is still retried with a backoff capped at 30 seconds.
- brain-common's `internal/google-ledger` exports `storedRecord`, the reader of a stored record that the host's state, its undo and the CLI's settlement now share, and `GoogleLedger` gains `standaloneWrites`.

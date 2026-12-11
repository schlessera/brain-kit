---
"@schlessera/brain-common": patch
"@schlessera/brain": patch
"@schlessera/brain-ui-server": patch
---

**Every reader that acts on a Gmail undo record reads it one way, and the Google ledger's listings open it read-only (#5599).**

- A standalone or host write whose record is valid JSON but not an object, a draft's included, is now unreadable to the next write's settlement and to host start: it is set aside `unknown` with its record kept as stored, and why and when beside it, like any other unreadable record. A draft update's provenance stops at such a record instead of skipping it and trusting an older one, so the update asks on a card.
- `brain google writes` and `brain google approvals`, and the host's approvals listing, open the ledger read-only: a store made before the set-aside cause is listed as it is, its columns never added, and a log a writer left when it stopped is read, never copied into the ledger. A missing ledger still lists nothing and is not created.
- `brain google writes` lists a row whose id or account is empty, which no write stores, as `readable: false`, with that value `null`.

---
"@schlessera/brain": minor
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
---

`brain google connect --write` connects for Gmail writes (#5518). It asks for the read and identity scopes `connect` asks for plus `https://www.googleapis.com/auth/gmail.modify`, the one scope every Gmail write tool accepts. A grant missing a requested scope refuses `scopes_missing`, naming the missing scopes, and one beyond the requested set refuses `scopes_broader`; neither stores a token. A `--remote` attempt is finished with the same `--write` choice, or it refuses `pending_changed`. `brain google status` has `scopes.write`, whether the stored grant holds the write scope (`null` when no record opens), and does not count that scope as broader. A Gmail write on a connection without it, standalone or hosted, refuses `unavailable/write_scope_missing` before any ledger entry, card or Google request, with a message that says to run `brain google connect --write`; reads work on either connection. The host's credential status reports the same as `writeScope`, and `@schlessera/brain-common/internal/google-token` exports the scope as `GOOGLE_GMAIL_WRITE_SCOPE`.

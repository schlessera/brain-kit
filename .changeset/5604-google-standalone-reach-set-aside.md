---
"@schlessera/brain": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

**`brain google disconnect` names the Always choices it cannot reach and forgets an inspection's tokens, and the chat's list of Gmail changes that may have happened says why and when one was set aside (#5604).**

- `brain google disconnect`'s confirmation and `--json` answer list, additively and after the five values before it, `google_always_choices`: an Always choice saved on the Google account applies to a local agent's writes too, and disconnect cannot remove it. The values the server's disconnect also lists are named as it names them.
- A disconnect also forgets the token session of every inspection `brain google status --catalog` opened through the same service, as it forgets its own: a refresh such a session has in flight is aborted and hands out no token. No `brain google` command holds both in one process today; a caller that keeps one service for both does.
- `GoogleUnknownChange` takes an optional `setAside: { reason, at }` (`GoogleUnknownSetAsideReason`: `write_record_unreadable` or `undo_record_unreadable`; `at` a host-formatted date), and `GoogleUnknownChanges` draws, under such a change, that Brain could not read its record, or its undo's, when it restarted, and set it aside then.
- The chat's list of Gmail changes that may have happened passes the cause the undo listing returns (`setAside`) to that line, in the reader's time. A cause this screen cannot read is left out, and the change is still listed.

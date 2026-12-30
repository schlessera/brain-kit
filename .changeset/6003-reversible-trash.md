---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A Gmail trash can be undone (#6003). On a host, a trash is `reversible` when every label its messages held before it can be put back: the journal offers **Undo** for seven days, which takes each message out of Trash and adds back the labels Gmail did not restore, `INBOX` included. A message in Spam, or with a label Gmail's tools cannot add, keeps the trash `irreversible`, on a card, with no undo.

**Check your policy.** A reversible trash follows `google.modes.reversible`, so a policy with `reversible: allow` now runs it without a card in a session that has read no untrusted content, and `irreversible: deny` no longer stops it. `google.operations["gmail.trash"]` now accepts `allow`; set it to `ask` to see a card for every trash, or to `deny` to stop them all. A trash is never remembered or allowed for a session, and `brain google gmail trash` still refuses from a terminal.

- The `gmail.trash` approval card, the tool's success result and `GoogleMailTrashProps.effect` may be `reversible`.
- The trash tool's description says the host's policy decides each call. A chat opened before this version keeps the description it opened with (`CalendarRoster` adds `"trash-asks"`).
- A `google_call` audit event keeps at most 51 `confirmations` (it was 26), for an undo's two calls per message.

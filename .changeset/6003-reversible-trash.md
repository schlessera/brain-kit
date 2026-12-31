---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A Gmail trash can be undone (#6003). On a host, a trash is `reversible` when every label its messages held before it can be put back: the journal offers **Undo** for seven days, which takes each message out of Trash and adds back the labels Gmail did not restore, `INBOX` included. A message in Spam, or with a label Gmail's tools cannot add, keeps the trash `irreversible`, on a card, with no undo. So does a trash of whole threads when Gmail does not name the thread of each message it reads.

**Your policy asks and denies as before.** A trash still follows `google.modes.irreversible`, even when it can be undone: it asks by default, `irreversible: deny` denies it, `reversible: allow` never skips its card, and `google.operations["gmail.trash"]: ask` or `deny` still takes precedence, so `ask` shows a card even under `irreversible: deny`. To let restorable mail go to Trash without a card, set `google.operations["gmail.trash"]: allow`, which the policy now accepts. That holds only in a session that has read no untrusted content and within the policy's limits; mail an undo cannot restore still asks, or is denied. A trash is never remembered or allowed for a session, and `brain google gmail trash` still refuses from a terminal.

- Settings › Google offers **Allow** on the Trash row, and `googleOperationModes` in `@schlessera/brain-ui-kit` gives the modes each operation takes.
- A trash card still has no single-key Allow, in the chat, the Actions pane or `GoogleMailApprovalCard`, even when the trash can be undone: only its button allows it, and `d` denies. `googleApprovalKeys` takes the card's `operation` as an optional second argument; a host that binds keys itself passes it.
- The `gmail.trash` approval card, the tool's success result and `GoogleMailTrashProps.effect` may be `reversible`.
- The trash tool's description says the host's policy decides each call. A chat opened before this version keeps the description it opened with (`CalendarRoster` adds `"trash-asks"`).
- A `google_call` audit event keeps at most 51 `confirmations` (it was 26), for an undo's two calls per message.

---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": minor
---

**Google's host keeps a failed withheld mark until it lands, corrects an audit line a late read refusal outdated, and lets nothing of a fenced call or an undo land behind a disconnect's purge (#5604).**

- A read answer that never left, whose withheld mark could not be written to its row, is written again at each later replay of its chat and on a timer that backs off from one second to a minute, until it lands; the host log says once that it failed, and once that it landed. A host restart before then still replays the item as answered.
- An answer chosen for one of a Gmail call's reads that is withheld after the call's `google_call` line was written (a write's pre-read its factory did not await, refused `admission_closed`) records that line's correction: the same `callId`, tool, operation, view, outcome, code and reason, the new optional field `corrects: "approvals"`, and the call's approvals as they ended. Each line now keeps its approvals as they stood when it was written.
- Once the disconnect fence took a read's call, an answer of it that never left is still marked withheld on its row, so a chat the owner keeps replays it withheld, but no frame is sent to the chat; the mark finds no row of a chat the purge emptied, so it recreates none.
- Disconnect aborts every token refresh still running, one a reconnect displaced from the shared flight included, so no credential-bearing request outlives it.
- An owner's undo still running once a disconnect's purge began writes no release or settlement of its claim, now or on a retry; host start settles a claim the purge did not remove.
- A disconnect waits, within the 30-second drain bound, for the `google_call` lines it found on their way when its purge began, then empties the audit store once more; a line still on its way past the bound is named in the host log. Every line now names the fence epoch its call was admitted in, and emptying the audit store fences every earlier epoch in the same step, so the store refuses such a line whenever it lands; a call fenced while its note record is taken back for a changed model recipient starts no line at all. The answer's `unrecordedWrites` is documented as an upper bound.
- A send whose outcome is unknown keeps its `outcome_unknown` error, which says the mail may have gone, when the turn's model recipient changes before its answer is released, instead of the generic training refusal; so does a write whose chat could not be marked or recorded, whose `recording_unavailable` error says it may have been made.

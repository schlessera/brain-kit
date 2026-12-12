---
"@schlessera/brain-ui-kit": minor
---

`GmailMessage` takes a `draft` and draws the owner's unsent draft as one: a "Draft" chip leads the labels in place of Gmail's own `DRAFT` label, the head line names the recipients ("To Telemachus · cc Eumaeus", or "— no recipients yet") and when it was saved, nothing says unread, and the content view's line reads "Content view · draft text · not checked". A draft Gmail returned without its message says "Gmail returned this draft without its message." with the draft's id, and offers nothing to press.

New `GmailLabelList` shows an account's labels: system labels as words in Gmail's order, UNREAD and STARRED included, then the owner's labels alphabetically, with thread and message counts. A zero unread count is left out on screen but read out, and a count Gmail did not give shows as "—", never 0. After the first twelve of the owner's labels, "Show all N labels" expands the list in place and moves focus to the first row it revealed.

The rest of a cut Gmail body says when it can't be shown because the message in Gmail no longer starts with what Brain read (`changed`), and who answered a load that failed (`failure`): Gmail, Brain's server, or nobody. A refusal that a retry would get again offers no Try again, and a connection that is gone or revoked is named as such.

---
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": patch
---

Keep oversized answers editable and show a live character count. The new `tooLong` and `invalid` delivery states keep rejected answers out of the send queue. The editor counts up to 20,000 UTF-16 units per answer. Grouped questions announce submission only after the answer is recorded. An answer is copied when it is submitted, so later changes to the caller's object cannot alter what is checked, saved or sent.

---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-common": patch
---

A Gmail read the owner denied answers `approval_denied/approval` when only its label list's approval met a transient hold, never `unavailable/brain_busy`: the read went on without label names, and the owner's denial of its own card stands (#6121). A Gmail read or search whose label list cannot be read, its approval declined or held included, still answers with every label name `null`, and the Google tools host's log now says the answer named no labels (`createGmailReads` takes an optional `unnamed` hook). A Gmail write's allowed answer that its last check keeps refusing is handed to the caller's `held` wait at most `GOOGLE_HELD_ANSWER_WAITS` times, so an inconsistent `held`/`answer` pair refuses instead of making the answer again without end.

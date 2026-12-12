---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

The Gmail message-body display route can show a body Google asks to approve (#5278). When Google asks, the chat's session grant for reading emails answers it, exactly as it would a turn's read: the same live checks, one of the grant's 100 answers, a `google_read_answered` record and a `google_call` audit entry with `answeredBy: "grant"`. The route raises no card. Without such a grant Google gets no answer, and the route refuses 403 `approval_denied` with the reason `no_session_grant` and a message saying how to make one; while any label is hidden it answers 404 `not_found`. When the chat's read grants cannot be read, the route cannot tell whether a grant would answer, so it refuses with the reason `approval`, or `not_found` while any label is hidden, and the card shows a failure rather than asking for a grant that may already exist (#5542). A turn's read that can raise no card is audited `grant_storage_failed` in that case, not `no_card`. When Google asks nothing, the route reads the body directly.

The rest of a cut Gmail message says when it needs a grant (#5542). `GmailDetailState` has `"needs-grant"`: the detail section says the rest of the message shows once this chat holds a session grant for reading emails, given by "Allow for this session" on a Google read card for an email in the chat, and keeps Try again. ui-react draws the route's 403 `approval_denied` with the reason `no_session_grant` as that state; every other `approval_denied`, and every other failure, keeps its own state.

Each answered Google read record carries the optional `sourceToolUseId` of the tool call whose read Google asked about (#5343), and the chat draws one call's answered reads as one line, such as "Google asked to read 3 threads: allowed with the search". Only that id groups records: two calls' records never share a line, and a record without it stays a line of its own.

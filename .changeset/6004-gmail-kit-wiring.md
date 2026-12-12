---
"@schlessera/brain-ui-react": patch
---

A Gmail draft read renders as the kit's draft (`GmailMessage` with `draft`) in both views: a "Draft" chip leads its labels, its head line names its recipients, and a cut draft body offers "Show the rest" as a message's does. A draft Gmail returned without its message says "Gmail returned this draft without its message." with the draft's id, and offers nothing to press. The account's label list renders as `GmailLabelList`: UNREAD and STARRED are both listed, the owner's labels sort alphabetically, and a count Gmail did not give shows as "—", never 0.

"Show the rest" on a message whose full body in Gmail does not begin with what Brain read says the message changed in Gmail, never that Gmail is unavailable. A failed load says who answered: Gmail ("Gmail refused access to it."), Brain's server ("Brain's server answered 502.", "Brain's server refused the request.", "Brain's server didn't allow it for this login."), or nobody ("No answer from Brain's server."), and never prints the host's reason token. A refusal a retry would get again (`forbidden`, `invalid_input`) offers no Try again. A Google connection the owner disconnected, or with no token, reads as no account connected, and a revoked one as revoked.

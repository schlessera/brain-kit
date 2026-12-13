---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain": patch
---

A Gmail thread read asks for one approval per page, its listing's (#6038). Once the owner allows a thread read's listing, on its card, under a session grant or by Google's Always, the host answers that page's `get_message` reads of the messages the listing returned with Allow once, in the same call and without a card. Each is recorded as the message read it is, with the new `GoogleReadAnswered` kind `{ kind: "thread" }` (and `answeredBy: "thread"` in the `google_call` audit's `approvals`), and drawn as an answered line that says it was allowed with the thread read (`GoogleReadAnsweredBy` kind `thread` in `GoogleReadAnsweredLine`). A read of a message the listing did not return, a read in another call or after the call ended, and every read after a declined, refused or withheld listing fall back to the usual rules (a session grant, otherwise a card); a page read answered by its listing never uses the session grant. `brain google gmail read` asks the terminal once for a thread page the same way, and prints an answered line for each page read.

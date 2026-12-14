---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-sdk": patch
---

The `brain_google_gmail_modify` and `brain_google_gmail_trash` descriptions say how a thread over the per-call limit by itself goes through: by its message ids from a read, only those the change applies to; their refusal line, and the Gmail bullet of the system brief, split an `items_per_call` refusal instead of stopping, and the bullet names the one `brain_busy` retry (#6085). When the thread target a modify or trash stopped at holds more messages than the limit by itself, its `policy_denied/items_per_call` refusal names that route ("One thread holds 26 messages; act on its messages by id from a read, only those the change applies to.") with the same `count` and `limit`; a call over the limit only because of several targets says "Split it.".

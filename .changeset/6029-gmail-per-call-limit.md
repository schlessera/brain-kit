---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain": minor
---

The `brain_google_gmail_modify` and `brain_google_gmail_trash` descriptions state the per-call limit before any call: at most 25 messages per call, a thread counting as all its messages, with `message_count` in search results to plan batches (#6029). A modify or trash over that limit, or over the policy's `google.limits.items_per_call`, refuses `policy_denied/items_per_call` with a message that names the messages it counted and the limit it met ("This modify covers 26 messages in its threads; at most 25 per call. Split it. Nothing was changed."), and its error carries both as `count` and `limit`. A count taken before every thread was read says "at least". `brain google gmail modify` gives the same message and, with `--json`, the same fields.

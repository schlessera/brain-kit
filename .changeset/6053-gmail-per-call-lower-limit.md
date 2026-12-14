---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

A Gmail modify or trash whose thread target passes the policy's `google.limits.items_per_call`, when that limit is below 25, refuses at the first thread past it, before the remaining threads or any message are read, and its first refusal names the policy's limit in the policy's words ("This modify covers at least 12 messages in its threads; the policy's google.limits.items_per_call allows at most 10 per call. Split it. Nothing was changed." for two threads of six messages), with `count` and `limit` to match (#6053). A host refusal that carries `count` and `limit` keeps both in the tool result.

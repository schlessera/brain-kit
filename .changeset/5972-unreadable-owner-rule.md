---
"@schlessera/brain-ui-server": patch
---

When the host cannot read who its owner is, the Activity statistics, inbox and digest routes now refuse that one request with 403 and log the error's class, instead of answering 500. `GET /api/status` still answers without its `google` field in that case, and now logs why.

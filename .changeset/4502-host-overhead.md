---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": patch
---

A refusal for the host's private state now reads the same everywhere. A chat, retry or handoff with file references reports it before any file is read, instead of an unavailable attachment, and a journal error that wraps it keeps its cause. `PRIVATE_STATE_IN_BRAIN` and `DATABASE_IN_BRAIN` are new error codes for refusals that used to be `BACKEND_ERROR`, and a refused `retry_receipt` may carry `code` and `failure`. Status and Activity offer no strict fallback for any of these reasons, keep the `egress` facts, show a refusal that appears after boot or that a deferred CLI version check found, and put it ahead of `server_cwd_in_brain`.

---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-ui-server": minor
---

Each interactive Claude turn now records which host facts it resent and why an acknowledgement missed (#6505). The backend reports a new `host_context_resend` activity event once per turn whose prompt was released: each fact key its host-context block carried with the UTF-8 byte size of the fact's text, never the text, and, when the facts were not acknowledged, a `missed` reason (`no_transcript`, `text_differs`, `worker_finish_failed` or `transcript_refused`). The host keeps it on the run's root span and serves it as `hostContext` on `GET /api/activity/runs/:runId` and as per-key and per-reason sums in `window.hostContext` on `GET /api/activity/stats`; it never enters provider content or the `query_activity` tool. `sessionPromptContext().prepare` also returns `resent` (`SessionPromptResent`), and `HostContextMiss` and `ActivityHostContextResend` are new protocol types.

---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

The protected server status now reports what the server can do for a brain, how strongly each protection holds and how recent the evidence is. Its `limited` summary says when a feature is unavailable or a protection is reduced. The new `capabilityReport` field is additive; the worker host status is unchanged. A turn, a handoff summary, Undo and new managed sources or worktrees now also ask for their capability after their own live checks, so Undo answers 503 `capability_unavailable` when native storage does not answer. A server that drafts no handoff summary, as in local mode, says so with `server_hello.capabilities.handoffSummary: false` and answers a request for one with a failed `handoff_draft`. A refused turn ends with the WebSocket error code `CAPABILITY_UNAVAILABLE` on a hosted server too. Affected contract components: `docs/integration-contract/http.md` and `docs/integration-contract/wire.md`.

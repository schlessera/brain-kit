---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

The protected server status now reports what the server can do for a brain, how strongly each protection holds and how recent the evidence is. Its `limited` summary says when a feature is unavailable or a protection is reduced. The new `capabilityReport` field is additive; the worker host status is unchanged. A turn, a handoff summary, Undo and new managed sources or worktrees now also ask for their capability after their own live checks, so Undo answers 503 `capability_unavailable` when native storage does not answer. Affected contract component: `docs/integration-contract/http.md`.

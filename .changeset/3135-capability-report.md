---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

The protected server status now reports what the server can do for a brain, how strongly each protection holds and how recent the evidence is. Its `limited` summary says when a feature is unavailable or a protection is reduced. The new `capabilityReport` field is additive; the worker host status is unchanged. Affected contract component: `docs/integration-contract/http.md`.

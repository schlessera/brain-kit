---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

Accept one host's reviewable inputs as a single recorded decision. A password-mode owner prepares and commits `POST /api/sessions/:id/safety/reviews/host/prepare` and `/host/:requestId/commit` with one host and the exact inputs shown for it (at most 100); the host derives each input's host from its own verified provenance and records one decision covering every named input, or refuses the whole request and records nothing. Hosts offer it in the additive `server_hello.safetyHostReview`, the SDK adds `safetyHostReviewBodySchema` and its receipt and response schemas, and the UI client gains `safetyHostPrepare` and `safetyHostCommit`, which never call a host that did not offer the review.

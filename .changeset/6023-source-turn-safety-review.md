---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

Accept one source's inputs from one turn as a single recorded decision. A password-mode owner prepares and commits `POST /api/sessions/:id/safety/reviews/group/prepare` and `/group/:requestId/commit` with `group: "source_turn"` and the exact inputs shown for that group (at most 100); the host derives each input's source, detector and turn from its own record and records one decision covering every named input, or refuses the whole request and records nothing when any input fails or the inputs do not share one source, one detector and one turn. Hosts list the kind in the additive `server_hello.safetyHostReview.groupKinds`, the SDK adds `safetyGroupReviewBodySchema` with its receipt and response schemas, and the UI client gains `safetyGroupPrepare` and `safetyGroupCommit`, which never call a host whose offer does not list the kind.

---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

Let one host's "Save rule" accept that host's inputs as one decision, or save the rule alone. `POST /api/sessions/:id/safety/reviews/future/host/prepare`, `/commit` and `/status` publish and prove the reviewed rule first, then commit the per-host decision over the named inputs; with no input named the rule is saved and no verdict is recorded (`stage: "rule_saved"`). The rule's selector comes from the host's own record of `ruleOccurrenceId`. A per-host handle bound to a "Save rule" cannot commit before the rule's publication is proved. Hosts advertise it with `capabilities.sessionSafetyHostFutureRules`; the SDK adds the prepare, prepared, result and status schemas, and the UI client gains `safetyHostFuturePrepare`, `safetyHostFutureCommit` and `safetyHostFutureStatus`, which never call a host that did not advertise it.

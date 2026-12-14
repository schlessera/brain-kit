---
"@schlessera/brain-ui-server": minor
---

Additively records optional `taintReason` (`taint_not_allowed`, `taint_not_approved`, `network_approval_expired` or `network_approval_unconfirmed`) on version 1 `egress_denial` governance events when `reason` is `taint_allowlist`, and includes it in roadblock detail as `egress taint_allowlist (<taintReason>)` while preserving historical records and non-taint denials unchanged (#5709).

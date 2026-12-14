---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

Settles waiting connections promptly with 403 `network_approval_expired` (and `egress_denial.taintReason: "network_approval_expired"`) when a Network card expires as `safety_changed` (such as a current-revision allow racing a new taint class or an authority withdrawal), instead of silently raising an unlinked replacement card that leaves the tool waiting until its 300 s deadline (#5685).

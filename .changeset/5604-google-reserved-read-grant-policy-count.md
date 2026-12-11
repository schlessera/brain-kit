---
"@schlessera/brain-ui-server": minor
---

A Google read answer a session grant already chose is no longer sent once another host sees the policy change before its request leaves (#5604): the read's final admission compares the brain's policy count with the one the grant was reserved under, and withholds the answer when they differ or the count cannot be read. The read-grant store gains `policyGeneration(brainId)`, and the chat's grant list reads that count in the same statement as the grants.

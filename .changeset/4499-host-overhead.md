---
"@schlessera/brain-ui-server": patch
---

The private-state alias check now completes on trees with more than 200,000 entries. Beyond that size it is limited by time instead: 5 seconds for an admission and 60 seconds at startup. A tree that does not fit is still reported as unverified, never as clean.

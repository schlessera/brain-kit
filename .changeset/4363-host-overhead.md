---
"@schlessera/brain-ui-server": patch
---

A checkout receipt now includes files added to Git although an ignore rule matches them, and works with a split index. Reverting refuses with a conflict, showing the content, when an ignored file stands in the way.

---
"@schlessera/brain-ui-server": patch
---

Deleting an unused journal object no longer scans every checkout receipt: the receipts carry an index on their pack hash, admitted within the journal's capacity like the other derived indexes.

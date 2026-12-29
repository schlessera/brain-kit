---
"@schlessera/brain-ui-server": patch
---

A turn's checkout receipt now starts from the endpoint that completed last, even when an earlier-started turn finished last. A checkout replaced by an unrelated repository starts from its own HEAD, also with another object format. Turns whose receipts overlap on one checkout report shared attribution.

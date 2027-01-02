---
"@schlessera/brain-ui-server": patch
---

Saving a draft no longer reads every stored attachment to check the draft storage limit; it reads only the files that drafts and outgoing messages reference. The limit and what counts against it are unchanged.

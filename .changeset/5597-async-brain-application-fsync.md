---
"@schlessera/brain-ui-server": patch
---

Move brain application prepare-phase temp-file I/O (`open`, `writeFile`, `chmod`, `sync`) and post-commit target-directory `fsync` off the main event loop while preserving the synchronous #1445 validation-to-publish-and-`turnTree.commit` burst and crash durability guarantees.

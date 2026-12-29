---
"@schlessera/brain-ui-server": minor
---

A turn that is already running now loses `brain_read_base` as soon as a later isolation check finds private state inside the brain, or cannot verify that it is outside. This covers hosted and autonomous turns. The next check that verifies restores the reads without a restart, and a read itself runs no check.

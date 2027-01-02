---
"@schlessera/brain-ui-server": patch
---

The record of a managed worktree that was released or expired and then removed is deleted after 30 days, so the tables each turn's end reads no longer grow with every worktree a host has had. A record is kept while a worker, an unfinished removal, a checkpoint, an unresolved finding or a restoration still needs it. No worktree or file is deleted by this.

---
"@schlessera/brain-backend-claude": patch
---

The Gmail note rule leaves Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit` into a launched worker's own `/tmp` unchecked (#6062): a target named there, outside the brain root and every place the launcher mounts host content at in `/tmp` (a strict worker's writable areas, its data tree, its managed worktrees and its reference views) and the runtime's state directory, whose memory notes outlive the turn, may carry a Gmail id or mail text. The backend decides from the name and the turn's sandbox plan alone. A name outside `/tmp`, a relative name, and one that holds `..`, starts `~`, holds NUL or is empty are checked, as is every native write of a turn with no sandbox plan. A target under a directory the host names as shared with the worker is decided by where it lands in the host's view.

---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

The Gmail note rule leaves Claude's `Write`, `Edit`, `MultiEdit` and `NotebookEdit` into a launched worker's own `/tmp` unchecked (#6062): a target named there may carry a Gmail id or mail text when it is outside the brain root, the fixed places the launcher mounts in `/tmp` (the runtime's state directory, whose memory notes outlive the turn, a strict worker's writable areas, its data tree, its managed worktrees and its reference views) and every runtime path the turn's sandbox plan restores, at its own name and at its real path on the host. The backend decides from the name and the plan. A name outside `/tmp`, a relative name, and one that holds `..`, starts `~`, holds NUL or is empty are checked, as is every native write of a turn with no sandbox plan. A target under a directory the host names as shared with the worker is decided by where it lands in the host's view. A file the answer links in turn temp is copied into `.brain/scratch/turns/<turnId>/` only after the note rule, asked about it as a `Write` of its bytes there, lets it; a file the rule refuses or cannot check stays in turn temp and is recorded as a `promotion_refused` governance event with the reason `google_note_rule`, while the turn's other files are copied. For backend authors, `TurnTempPromotionRefusal` includes `google_note_rule`.

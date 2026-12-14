---
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

The Gmail note rule reads a `tail` that follows its file (`-f`, `-F` or `--follow`, in any spelling GNU `tail` takes) as a command that may write, so it is checked (#6055). On Claude's native path a call's first deny is kept per admission, and only while that admission's PreToolUse hooks run, so a later call under a reused tool-use id answers with its own reason (#6055). A launched worker reports each place below `/tmp` where its launch mounts something of the host's, runtime paths derived from its command included, and Claude's native writes there meet the rule; while no worker runs, or when its launch cannot be read, every name in `/tmp` is checked (#6064). Promotion shows the rule a linked file whole, up to 1 MiB, never a part of it: a larger file is copied only in a chat that holds no Gmail content, and is otherwise recorded as a `promotion_refused` governance event with the reason `google_note_rule` (#6064). `MultiEdit` meets every refusal and observation Claude's other native writers meet (#6064). For backend authors, `TurnTempPromotionGate` takes an optional `maxBytes` and `checkUnread`, and `LaunchedWorker` an optional `tmpMounts`.

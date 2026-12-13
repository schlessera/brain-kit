---
"@schlessera/brain-ui-server": patch
---

A Claude `Grep` in `content` mode that names one file no longer raises an input to review in a chat without a worker view when that file is canonical brain data (#6024). Ripgrep prints a single file's rows without a filename, so the host could not tell which file each row came from. When the named path, absolute or relative to the call's reported working directory, resolves on the host to a regular file inside the brain, and every row is numbered with no filename, the rows are attributed to that file: a canonical note raises nothing, a file under `workspaces/` raises `workspace_read` for that file, and a file the user marked untrusted stays marked. A symlink leaving the brain, a missing path or a directory still raises the one unknown input per call. Strict and restricted workers keep their checkpoint check.

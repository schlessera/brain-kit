---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

The UI server's three remaining `/proc/<pid>/stat` parsers now read the line through the host runtime's one stat reader (#5068). Those are the writer gate's `processStart`, shared scans' `alive`, and the storage reader child's parent guard. The owner is exported for first-party use through a narrow `@schlessera/brain-host-runtime/internal/proc-identity` entry, so the leaf SQLite write workers load stays free of the runtime's barrel. The storage reader child loads that entry by a verified resolved path, the way it loads the core reader. The child also refuses that entry when it resolves inside an existing brain. A stat line that cannot be parsed, which a real kernel never writes, now reads as unknown liveness (`processLiveness` returns `null`). Every lease, gate and row an unknown process holds is kept, as before. Storage-scan cleanup never signals an unknown worker and refuses instead, and native-brain and reference-worktree recovery count it as unverifiable. The storage child's guard ends the child when its parent's line cannot be parsed.

---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

The UI server's three remaining `/proc/<pid>/stat` parsers now read the line through the host runtime's one stat reader (#5068). Those are the writer gate's `processStart`, shared scans' `alive`, and the storage reader child's parent guard. The owner is exported for first-party use through a narrow `@schlessera/brain-host-runtime/internal/proc-identity` entry, so the leaf SQLite write workers load stays free of the runtime's barrel. The storage reader child loads that entry by a verified resolved path, the way it loads the core reader. The child also refuses that entry when it resolves inside the brain. Two edge cases change, both for a stat line a real kernel never writes. `processAlive` treats such a line as another process, and only a missing or unreadable procfs still stands in for a match. The storage child's guard ends the child even when the parent's start time was unknown.

---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

The UI server's three remaining `/proc/<pid>/stat` parsers now read the line through the host runtime's one stat reader (#5068). Those are the writer gate's `processStart`, shared scans' `alive`, and the storage reader child's parent guard. The owner is exported for first-party use through a narrow `@schlessera/brain-host-runtime/internal/proc-identity` entry, so the leaf SQLite write workers load stays free of the runtime's barrel. The storage reader child loads that entry by a verified resolved path, the way it loads the core reader. Two edge cases change. A malformed stat line now counts as an unknown start time in `processStart`, as an unreadable one already did. In the storage child's guard it now ends the child even when the parent's start time was unknown. A real kernel never writes such a line.

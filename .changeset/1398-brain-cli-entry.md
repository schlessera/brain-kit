---
"@schlessera/brain": minor
---

Added `@schlessera/brain/cli` (`@experimental`), an entry that resolves to the `brain` program so another package can start it as a child process. Under Bun it is the source, otherwise the build, like every other entry. It exports no names, and importing it runs a command and exits. The `brain` command itself is unchanged.

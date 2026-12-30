---
"@schlessera/brain": minor
---

Added `@schlessera/brain/cli` (`@experimental`), an entry that resolves to the `brain` program for launching a subprocess only: resolve it and run `brain` or `brain mcp` as a child. Under Bun it is the source, otherwise the build, like every other entry. It exports no names, and importing it runs the CLI and can exit the calling process. The `brain` command itself is unchanged.

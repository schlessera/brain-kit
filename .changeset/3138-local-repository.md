---
"@schlessera/brain-ui-server": minor
---

A local development server works with the opened repository alone. A request for a managed source or worktree is refused by name before anything is fetched or created, and says to work in the opened repository. Records and files an earlier hosted run left are not changed. The server never prunes the repository's `.brain/scratch` files on its own; `brain scratch prune` still does when you run it. Hosted servers are unchanged. Affected contract component: `docs/integration-contract/mcp.md`.

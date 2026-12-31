---
"@schlessera/brain-ui-server": minor
---

A local development server works with the opened repository alone. A request for a managed source or worktree is refused by name before anything is fetched or created, and says to work in the opened repository. Records and files an earlier hosted run left are not changed. The server never prunes the repository's `.brain/scratch` files on its own; `brain scratch prune` still does when you run it. It removes, moves or replaces an upload, a photo set or a staged arrival only when its own state directory recorded making it, and it keeps an old index beside the documents. A photo that would replace another file is refused with `409 ATTACHMENT_CHANGED`. Hosted servers are unchanged. Affected contract components: `docs/integration-contract/mcp.md` and `docs/http-api.md`.

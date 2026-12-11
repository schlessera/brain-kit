---
"@schlessera/brain": minor
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": patch
---

**`brain google status --catalog` compares Google's live tool list with the tools brain-kit calls, a Google disconnect names every place it cannot reach, and proxy mode has no Google owner (#5604).**

- `brain google status --catalog` (additive) lists the live tools of each Google MCP server the policy turns on, the way a call's discovery lists them, and adds `catalog` to the status data, keyed by server: `{ state, reason, missing, incompatible, unlisted }`. `missing` names the tools brain-kit calls that Google no longer lists, `incompatible` the ones Google lists with an input that no longer accepts what brain-kit sends, and `unlisted` the tools Google lists that brain-kit does not call; names only, never Google's descriptions. It calls no tool, sends nothing while status reports the credential unavailable (`not_checked`), and a list it cannot read is `failed` with the transport's reason, without changing status's other answers or its exit code. Each access token it uses comes from status's own inspection, run again before each one, which reads the token file first and the disconnect, revocation and connection records after it: a restriction raised meanwhile stops the check before any refresh, and a token is only for the connection status judged. Without the flag, status still never contacts Google. `@schlessera/brain-common/internal/google-mcp` exports the check as `checkGoogleMcpCatalog`.
- A Google disconnect's preview and answer list, additively, the places the hosting guide already said it cannot reach: `activity_records`, `gmail_write_receipts`, `turn_journals`, `offline_devices` and `google_always_choices`, after `provider_copies`, `backups`, `exports` and `note_history`.
- The HTTP contract and the hosting guide state that `AUTH_MODE=proxy` has no Google owner in this release: each upstream user is its own account, so no route and no WebSocket message grants one Google authority or reaches Google. The Google tools, Settings' Google routes and disconnect refuse there; a route may answer 400 or 404 before its authority check, and none succeeds.
- Settings words each new place a disconnect cannot reach, instead of showing its identifier.

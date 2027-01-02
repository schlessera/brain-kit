---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A contributor can start the interface on an ordinary filesystem with `BRAIN_UI_MODE=local`, without managed native storage. Until `BRAIN_UI_LOCAL_TRUST` names the brain, the server shows files, recorded sessions, settings and status as data and runs none of the repository's code. Anything unavailable is refused with its reason and what helps. An agent's policy proposal and a chat's saved trust rule are among them: neither gets a card or an offer it could not keep. The repository's policy asks nothing of a connected Google account before then either: Settings shows the account, leaves its services unchecked and says why, and an endpoint check is refused. An `APIFY_TOKEN` is not used either, and Settings says so. A refused message is answered with the reply its sender waits for: a message sent with its draft comes back with the reason, a retry, a follow-up change or a saved exchange ends as refused, and a question whose dismissal was refused can be answered again. Hosted mode stays the default and still requires native storage. All additions are optional. Affected contract components: `docs/integration-contract/http.md`, `docs/integration-contract/mcp.md`, `docs/integration-contract/package-api.md` and `docs/integration-contract/wire.md`.

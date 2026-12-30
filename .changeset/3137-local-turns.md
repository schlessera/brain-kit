---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-backend-claude": minor
"@schlessera/brain-ui-backend-pi": minor
"@schlessera/brain-ui-server": minor
---

In local mode with a trusted repository, Claude and pi turns and the host tasks of a live voice conversation run. They use the ordinary sandbox when the machine supports it, and otherwise run with the developer's own access, which the capability report and the agent's instructions say. A turn is refused before anything starts when the repository's policy asks for more than the machine can enforce. A pi profile that the server's model relay does not carry may use its own login there. Undo is not available. Hosted turns are unchanged. Affected contract components: `docs/integration-contract/http.md` and `docs/integration-contract/wire.md`.

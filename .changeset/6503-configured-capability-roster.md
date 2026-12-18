---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-ui-server": minor
---

**Breaking in 0.46.0 (#6503):** a new Claude chat lists the external compute, Apify, host GitHub and Gmail with Calendar tools, and their briefs, only for the capabilities the deployment configured when the chat started. Before, every interactive chat listed all four and an unconfigured one refused each call. The UI server counts a capability as configured when `BRAIN_UI_COMPUTE_KEYS` binds a credential, `APIFY_TOKEN`, `BRAIN_UI_GITHUB_TOOLS_TOKEN` or `BRAIN_UI_GOOGLE_HOME` is set. A chat keeps the set it started with: a capability configured later reaches new chats only, and a chat started before 0.46.0 keeps all four. On a deployment with none configured a new chat's first request is about 36 KB smaller. pi is unchanged (#6511).

`@schlessera/brain-ui-sdk/server` adds the `@experimental` `DeploymentCapability` type, `DEPLOYMENT_CAPABILITIES`, `StartTurnRequest.configuredCapabilities` (omitted: all four), an optional fifth `retainAppend` argument and `capabilities()` on the `sessionPromptContext` store.

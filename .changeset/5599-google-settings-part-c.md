---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

Settings › Google says more of what the host knows (#5599). The endpoint check names, for an endpoint that answered, the tools Brain uses that its catalog no longer offers (missing, listed twice, or changed so Brain can't call them), and Settings shows them under the endpoint in a short sentence. While Google is restricted, the training confirmations stay listed with their Withdraw beside the remembered approvals, since a chat that holds Gmail results still sends them to a confirmed model provider; nothing there gives a new confirmation. The disconnect's answer names, under what didn't finish, the Gmail writes it cancelled that may have reached Google. A disconnect kept on the host is drawn on the account after a restart: that it began and didn't finish, or ended, when, and which step did not finish. A confirmation's address and account wrap between their parts at 320px, never inside one. ui-sdk adds `GoogleEndpointRead.missingTools` and types `GoogleDisconnectResultRead.unrecordedWrites`; ui-kit adds `GoogleEndpointView.missingTools`, `GoogleAccountView.disconnect`, `GoogleDisconnectRecordView` and `GoogleDisconnectAnswer.unrecordedWrites`; brain-common's internal Workspace MCP client answers `start()` with the allow-listed tools the catalog lacks.

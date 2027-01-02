---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A turn's journal summary records two optional facts from its admission: `codeChangesAllowed`, whether the chat allowed repository changes, and `workspacesWritable`, whether the turn's worker got a writable `workspaces/`. The notice under a tool that failed as read-only now comes back after a reload, follows the turn's own record whatever the chat's setting is by then, and stays away when the host withheld access the chat had asked for. Turns recorded before this are unknown and show no notice.

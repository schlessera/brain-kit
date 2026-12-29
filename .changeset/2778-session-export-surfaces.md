---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

You can export a session's stored evidence from its menu in the session list or from the desktop palette, and download the file. The agent can export the conversation it is in with `session_export`, which shows you a download card, and can copy that file into its own temporary files with `session_export_fetch`. Both ways give the same file, limits and refusals. An agent's copy goes with the turn and is never moved into the brain by a link.

---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-sdk": patch
---

The Activity view no longer loses its connection when very many runs are open. The list of runs a snapshot covers is now sent in parts when it is large, and a client keeps each run's cached steps until the last part has arrived.

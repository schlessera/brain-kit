---
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": patch
---

The pi backend owns its web-search configuration and exports `webSearchSettings`, an experimental adapter a host uses to show and edit it. If pi is configured but its package is missing or too old to export the adapter, `GET` and `PUT /api/web-search` answer 503 with the reason. The configuration file, its location and search behavior are unchanged.

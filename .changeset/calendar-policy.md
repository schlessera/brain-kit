---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
---

In 0.46.0 the Google policy accepts Calendar as a service, per-operation Calendar modes and an invitation allow-list. `brain policy check --json` includes `effective.google.calendar.invite`, empty by default. The shared transport checks the five Calendar read tools separately from Gmail (#4221).

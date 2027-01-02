---
"@schlessera/brain-ui-server": patch
---

Closing the app waits for schedule file checks and writes that are still running before it closes the database, so shutdown no longer makes them fail with `Cannot use a closed database`.

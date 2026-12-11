---
"@schlessera/brain-ui-server": patch
---

A refusal SQLite raises in the UI database's write worker now reaches the host as `SQLiteError`, not `Error` (#5612). Bun builds its `SQLiteError` with a constructor named `Error`, so a database refusal crossed the worker under the generic class, and what the host logs or keeps about it read `Error` where it names the class, such as the WARN about a Google availability change it could not record. Every other error keeps the class it crossed with before.

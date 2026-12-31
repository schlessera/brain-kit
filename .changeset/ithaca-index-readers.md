---
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Breaking change before 1.0 (#701). Retire direct-SQL compatibility for
`brain.db` under #343 Q7. Under #343 Q1, remove `openBrainDb`, `withBrainDb`,
`BrainDbUnavailableError` and `MIN_BRAIN_SCHEMA_VERSION` from the public
`@schlessera/brain-ui-server` entry. Migrate readers to
`@schlessera/brain/queries` and handle its typed errors. Core still exports
`SCHEMA_VERSION` for diagnostics. CLI, MCP and HTTP results are unchanged.

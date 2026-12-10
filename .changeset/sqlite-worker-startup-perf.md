---
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-ui-server": patch
---

Speed up fresh UI SQLite database initialization and write-worker channel startup by batching fresh-database migrations, atomically reusing an in-process migrated template for repeated fresh databases, prefetching queued write-worker channel modules in arrival order, and narrowing internal barrel imports on the write-worker path.

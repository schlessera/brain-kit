---
"@schlessera/brain-ui-server": patch
---

Speed up SQLite write-worker startup by extracting lightweight leaf helpers to decouple heavy transitive imports from write-worker modules, finalizing prepared statements across write-worker paths, batching contiguous post-split fresh migrations in one transaction, keeping production `close()` terminating write-worker threads (#4369) while providing a test-only `withSqliteWriterPoolForTest` idle-worker pool that terminates on any unfinalized statement or error, and accepting an internal `googleOverrides.hostEnv` override in `createApp`.

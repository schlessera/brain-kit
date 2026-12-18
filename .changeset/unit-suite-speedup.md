---
"@schlessera/brain-ui-server": patch
---

Speed up SQLite write-worker startup and ephemeral database setup by extracting lightweight leaf helpers to decouple heavy transitive imports from write-worker modules, finalizing prepared statements across write-worker paths, batching contiguous fresh migrations in one transaction, caching migrated `:memory:` database templates when no migration logger is attached, keeping production `close()` terminating write-worker threads with zero statement-tracking overhead (#4369) while providing a test-only `withSqliteWriterPoolForTest` idle-worker pool that terminates on any unfinalized statement or error, and accepting an internal `googleOverrides.hostEnv` override in `createApp`.

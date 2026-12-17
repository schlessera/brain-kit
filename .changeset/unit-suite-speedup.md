---
"@schlessera/brain-ui-server": patch
---

Speed up SQLite write-worker startup and clean shutdown by extracting lightweight leaf helpers to decouple heavy transitive imports from write-worker modules, finalizing prepared statements across write-worker paths, safely pooling cleanly closed idle write-worker threads while terminating on any unfinalized statement or error (#4369), batching contiguous post-split fresh migrations in one transaction, and accepting an internal `googleOverrides.hostEnv` override in `createApp`.

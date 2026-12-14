---
"@schlessera/brain-host-runtime": patch
---

Reduce startup time for Btrfs workers and separate worker identities. Avoid duplicate directory metadata reads when checking scratch and writable workspaces.

If your worker identity helper pins the exact Btrfs filter program, refresh its trusted copy with this update.

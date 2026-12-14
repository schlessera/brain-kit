---
"@schlessera/brain-host-runtime": patch
---

The promotion gate's per-turn read bound counts every byte it reads for a linked turn-temp file, including a read that stops short of the whole file, for example one that grows past its bound while it is read, and no read goes past what that bound has left. A later linked file the remaining bound has no room for is not asked about and stays in turn temp (#6106).

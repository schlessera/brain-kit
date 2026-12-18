---
"@schlessera/brain-host-runtime": patch
---

The promotion gate's per-turn read bound also counts the bytes of a read for a linked turn-temp file that fails after reading them: a retained-root read that fails partway, and a read that fails while its bytes are assembled or digested. Each part is charged as it is read, and `recoveredWorkerFile` reports each part it takes through an optional `onRead` callback (#6114).

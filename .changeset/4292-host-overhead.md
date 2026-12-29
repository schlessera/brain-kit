---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

After a tool result the host now stops the worker when its next model request leaves, not before it could send one. The model answers while the host records what the tool changed, which saved a median of 1.7 seconds per turn in the measurement behind this change. The answer is still read only after that record has committed.

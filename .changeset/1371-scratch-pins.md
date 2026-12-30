---
"@schlessera/brain-ui-server": patch
---

Fixed scratch files losing their protection from pruning when only an inline block linked them and the backend uses its own bridge tool prefix, and when a turn ended while the pin scan was running: the scan now keeps the links both of them found.

---
"@schlessera/brain-ui-server": patch
---

After a turn's history expires, a checkout revert keeps only its identity and outcome. A revert that still waits for running turns ends when the app closes, so another process's turn cannot hold up shutdown; an effect under way still settles first.

---
"@schlessera/brain-ui-server": patch
---

A maintenance schedule written as `bun run <entry> maintain` follows the same rule as `brain maintain`: a run whose Git step was skipped publishes its index and leaves `.git/` unchanged.

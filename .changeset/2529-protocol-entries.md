---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-host-runtime": patch
---

**Breaking:** protocol and tool-contract names are exported from one entry each. `@schlessera/brain-ui-sdk` (root), `/client` and `/server` no longer repeat them. The names, types and behaviour are the same at the new path.

- Every protocol name you imported from the root, `/client` or `/server`: import it from `@schlessera/brain-ui-sdk/protocol`.
- Every tool-contract name you imported from `/client` or `/server`: import it from `@schlessera/brain-ui-sdk/tool-contracts`.
- For example, `import { type AgentBackend, type ClientMessage } from "@schlessera/brain-ui-sdk/server"` becomes `import type { AgentBackend } from "@schlessera/brain-ui-sdk/server"` and `import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol"`.

Everything else on the three entries is unchanged.

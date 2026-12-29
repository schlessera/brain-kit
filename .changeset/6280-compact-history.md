---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
---

Replayed chat histories are smaller (#6280). When a row's parts already contain its answer or thinking text, a client that declares `compactHistory` receives that text once, and `parseServerMessage` restores the full row. Other clients receive the rows they always did. Streamed text and tool-input frames are also read faster, with the same result and the same errors.

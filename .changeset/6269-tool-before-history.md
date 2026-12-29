---
"@schlessera/brain-ui-react": patch
---

After a reconnect during a running turn, a tool call is no longer also shown under the previous answer (#6269). It happened when the tool started before the chat's history had arrived.

---
"@schlessera/brain-ui-backend-claude": minor
"@schlessera/brain": minor
---

A new hosted Claude session in a brain with module MCP tools now lists them from its first request, byte for byte as `brain mcp` lists them, instead of keeping the project's stdio server. A module whose tools cannot all be listed, or that has a tool that writes, keeps the stdio server with a named reason. A session keeps the module tools it was created with.

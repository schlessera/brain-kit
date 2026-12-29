---
"@schlessera/brain-ui-backend-claude": patch
---

A new hosted conversation on a brain whose project can start another MCP server now keeps tool search off. With it on, a server that became ready after the first request had its always-loaded tools added without a search, and every loaded tool moved on each later turn, which broke the provider cache.

---
"@schlessera/brain-common": patch
---

Gmail draft create, draft update and send work with Google's live Gmail MCP server, whose write tools define their attachment type under `$defs`. A definition only shapes fields brain-kit never sends; a reference on a field it sends still makes that tool unavailable.

---
"@schlessera/brain-ui-react": patch
---

The built-in Claude, pi and generic tool renderers read only the public
`ToolCallView`, like a third-party renderer, and each Claude tool has its own
registered entry. A tool of another backend that happens to share a Claude tool's
name (`Grep`, `Glob`, `Read`) no longer gets that tool's count wording in its row
header; it gets the generic line count.

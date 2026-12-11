---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

A repo path or wikilink in a receipt block's value opens in the file viewer, as the same path does in the answer's prose; before, the receipt drew it as plain text. A receipt loads the wikilink map itself, so a wikilink resolves in an answer that is the block alone. A shared or printed answer keeps the plain text. `Receipt` takes an optional `renderValue`, so a host can draw a row's value itself while the kit keeps its cell, glyph and wrapping. Wherever bare paths are linked (prose code, receipts, tool output), a path inside an address such as `https://host/get?file=plans/raft.svg` now stays text, and an empty `[[ ]]` keeps its text instead of disappearing.

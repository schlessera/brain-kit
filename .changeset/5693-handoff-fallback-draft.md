---
"@schlessera/brain-ui-react": patch
---

The handoff draft that needs no model now keeps the source's newest reply whole, reads each reply's text segments as separate paragraphs so a live chat and its replay give the same draft, and spends its character budget newest first: one long pasted ask is cut with a `[cut]` marker instead of pushing newer messages out.

---
"@schlessera/brain-ui-server": minor
---

`read_attachment` keeps the cells of a Word table apart. A row of a nested table reads as `[a; b]` inside the cell that holds it, and a literal `|` in a cell reads as `\|` (#6492).

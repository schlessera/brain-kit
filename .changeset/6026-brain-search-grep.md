---
"@schlessera/brain": minor
"@schlessera/brain-backend-pi": minor
---

`brain_search` and `brain search` take two more modes, `grep` and `semantic-grep`, which answer with lines or passages from canonical brain data only: the documents the index covers, never `workspaces/`, the scratch area or another excluded folder. `grep` returns each matching line with its path, line number and two lines of context on each side, for a literal query or, with `regex`, a JavaScript regular expression; `semantic-grep` returns the indexed passages nearest the query with their line ranges, and without embeddings degrades as `vector` does. The results come as `matches` or `passages` beside an empty `results` list. Pi's `brain_search` takes the same `mode` and `regex`. The tool's description and the brain MCP server's instructions now say that grep mode searches canonical data only while native grep over the brain also reaches workspaces, whose content needs review; a session started before the release keeps the earlier wording.

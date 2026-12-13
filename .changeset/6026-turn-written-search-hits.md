---
"@schlessera/brain-ui-server": minor
---

A `brain_search` grep or semantic-grep hit in a document the same turn wrote now carries the review state of the inputs the chat held when the turn wrote it: clean when each was accepted or there were none, otherwise an input to review of each of their sources, so it is reviewed with them and never reads as clean canonical data. A hit in any other indexed document still raises nothing. A call that may have written without naming its path (a shell, an unknown tool) counts as writing every document.

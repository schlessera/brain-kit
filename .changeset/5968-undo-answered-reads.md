---
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
---

The Google read requests a Gmail undo answered are drawn under the right undo (#5968). A change another tab undid no longer shows the reads of an earlier refused attempt, a refused undo keeps its reads when the change expired before its answer came, and the chat's list of Gmail changes that may have happened now draws the reads of an undo that may have run (`GoogleUnknownChange.reads`).

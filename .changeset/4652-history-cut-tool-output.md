---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-kit": minor
---

A replayed chat history marks every tool output it had to cut to fit its 400,000-byte bound: the call in `session_history` carries `outputCut: true`. An output that was JSON is withheld instead of sent cut mid-way, so a card that parses its result (the GitHub and Gmail reads) never receives JSON that no longer parses; a plain-text output keeps its start, ending `…[N chars elided]`. The agent's own history keeps every byte, and `GET /api/sessions/:id` still returns the whole output. `SessionHistoryMessage` tool calls gain the optional `outputCut`. The kit adds `ToolResultCut`, the note a card shows in place of such a result.

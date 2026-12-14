---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

A Gmail send whose request Google refused after it may have left, and which answers `outcome_unknown`, names that request's HTTP status on its `Google call refused` log line (#6112), a 401 included: the status is found through the request's own refusal the answer was made from, never through the answer's code. The owner's Gmail undo route names the HTTP status and bytes of the undo's own Google request on its line for the host's refusal, as the message body route does; neither reaches the route's answer. The Gmail tools host's lines for a failed step of its own state or bookkeeping (the note rule's cover and record, the chat's mark, the taint, the audit line, the write's decision, draft reservation, inverse, standing approval storage and their cleanups) name only the error's class, never its text. A Google MCP client's result carries no HTTP facts: the connection's `answered` callback is where a host learns them.

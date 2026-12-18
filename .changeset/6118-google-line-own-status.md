---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

Google host log lines name their own request's HTTP status in more places (#6118). The owner's Gmail undo route names the status of the undo's precondition read when its refusal says the target could not be read, and of a draft undo's read-back when the undo's outcome is unknown; a Gmail draft save whose read-back Google refused names that read's status; a Gmail write that Google refused as its turn ended, and which answers `outcome_unknown`, names the refused request's status, a 401 included. A refusal's status is now found only through the refusal it was made from, never by matching its code and reason, so a refusal never names another request's status. Host start-up, disconnect and Gmail read-card record lines name only an error's class from the fixed list, never its text, a name or a code its thrower set; the stored gap diagnostic is unchanged. Neither a tool result nor a route's answer names a status.

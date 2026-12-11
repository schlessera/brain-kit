---
"@schlessera/brain-ui-server": minor
---

A turn's live frames, cards and questions now reach only the connections of the turn's account: the principal that started it and the other logins of its account, by the rule retained history already follows. Another account on the same host, such as a proxy user or an agent login, no longer receives a turn's stream, tool results, approval cards, status, errors, follow-up queue or journal, is not re-sent its pending cards on reconnect, and its answer to a card, question, location or mask request or scope limit settles nothing and is told what an unknown request is told. Two logins of the owner still share every turn. Host-wide frames such as `live_settings` still reach every connection; no frame changes shape. `SessionCatalog.dialogueAudience` now takes any owner with a `principal_id` and optional `principal_account`, so a live turn's principal is judged by the same rule.

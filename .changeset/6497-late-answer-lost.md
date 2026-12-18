---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A late answer to a deferred question that the chat accepted but lost before its turn reached the model no longer leaves the question unanswerable (#6497). When Stop or a closing slot drops the queued answer, its sender is revoked, or its run fails first, the host gives the question back and re-sends it as awaiting after the stopped turn's result; the card opens again with the lost pick still chosen. If a later ask, a handoff or the chat's deletion ended the question meanwhile, the sender gets `closed`/`ended` and the card offers Send as message with the answer. A late answer that waited behind a turn still finishing is now drawn once when its turn starts, not twice.

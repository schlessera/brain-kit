---
"@schlessera/brain": minor
---

Restore matching mechanical-edit acknowledgements and revocations from the committed sync checkpoint when indexing a fresh clone or rebuilding after database deletion. A rebuild with the database present preserves pending local operations too. `brain index --force` discards acknowledgements in the index that are invalid, and says how many; it keeps every other one. Until then, an invalid acceptance counts for nothing, so its edit is flagged again, and `brain briefing` and `brain hygiene` keep working.

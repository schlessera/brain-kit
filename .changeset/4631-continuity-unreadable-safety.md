---
"@schlessera/brain-ui-server": patch
---

The safety projection no longer reads trust from a record payload that SQLite's `json_valid` rejects, such as a JSON5 or JSONB payload, or from a detector acknowledgement nested past SQLite's limit (#4631). It fails closed for that safety scope instead, so the scope never reads as normal while the value remains. An acknowledgement that is valid JSON but not an array now acknowledges no detector.

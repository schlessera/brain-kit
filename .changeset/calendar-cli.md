---
"@schlessera/brain": minor
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
---

**Breaking in 0.46.0 (#4223).** Explicit `brain briefing --json` now returns `{ text, calendar? }`. Remove `--json` to keep plain text, including in pipes, or read the JSON object's `text` field. With Calendar enabled, connected and approved, the optional section lists today's primary calendar events in the owner's time zone. Treat titles as untrusted.

Use `brain google calendar calendars`, `events` and `freebusy` for standalone reads. A Calendar-only connection requests no Gmail access, even with `--write`.

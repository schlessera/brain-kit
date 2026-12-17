---
"@schlessera/brain-ui-server": patch
---

Server log lines now start with the record's time in ISO 8601 UTC with milliseconds, for example `2026-07-12T09:15:02.417Z [http] request method="GET" …` (#5701). A script that parses lines starting with `[scope]` must skip the leading timestamp. `createConsoleLoggerProvider` takes an optional `now` clock.

The request log leaves out a successful (2xx/3xx) answer on the poll paths `/api/health` and `/api/vpn-check` that took less than one second. A failing or slow answer on them is logged, which now includes a failing or slow `/api/health` check. Every other path is logged as before.

A clean journal maintenance scrub, and one skipped while the journal is busy, now log at DEBUG instead of INFO; the pass is still recorded as an Activity span. A pass that quarantines or finds unaccounted objects, or does not simply finish clean, logs at INFO, and one with corrupt or pending objects still logs at WARN.

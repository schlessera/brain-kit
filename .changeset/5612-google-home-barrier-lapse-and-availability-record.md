---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-host-runtime": patch
---

The Google home's check no longer passes while a worker view still running lays no mask over the home because it was started behind a directory that kept the separate worker identity out, and that directory no longer does (an access ACL now lets the identity search it, its mode bits open, or its filesystem is no longer credited). The launcher now holds what each live view relied on until its worker's end is confirmed, and the check refuses with the new reason `home_barrier_lapsed` until those workers end or the directory keeps the identity out again; no running worker is stopped. `GET /api/status` and Google tool errors report it.

A worker termination or cleanup that fails before it can confirm the worker's end (an unreadable or malformed cleanup receipt, or a lost supervisor identity) is now refused as cleanup unconfirmed, so the launch keeps its live view's hold, its reservations and its output stage until a later cleanup confirms it.

Each change of the host's Google availability into, between or out of a refusal by the Google home's check (a `home_*` reason) is now also kept as the new governance event `google_availability`, once per change and across a restart, so the cause stays visible after it is fixed or the host redeploys. The host-log WARN stays.

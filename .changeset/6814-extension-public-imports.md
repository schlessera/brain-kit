---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": minor
"@schlessera/brain": minor
"@schlessera/brain-scrape": minor
"@schlessera/brain-geo": minor
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-module-jobs": patch
"@schlessera/brain-module-travel": patch
"@schlessera/brain-ui-server": patch
---

The helpers a single backend or module still borrowed from a private `/internal` entry are available from public entries, experimental until 1.0:

- `@schlessera/brain-host-runtime`: host errors, worker state limits, the host-qualification handoff, the worker file observer, recovered worker files and `nativeStartupCheckpoint`, which returns a copy of a live startup view's snapshot identity.
- `@schlessera/brain-ui-sdk/server`: `canonicalModelId`, `isMcpTimingServerName`, `acquireHostCredentialExclusion`, `turnTempSpace`, `classifyOutwardCall`, `outwardAdmissionRefusal` and `WORKER_PROVIDER_CREDENTIAL_ENV`. They are no longer on the unsupported `/internal` entries.
- `@schlessera/brain/read-definitions`, a new entry: the read tools' static definitions, without opening a database.
- `@schlessera/brain-scrape`: `hostOf` and `Semaphore`.
- `@schlessera/brain-geo`: `MAX_ROUTE_BYTES`.

Behavior is unchanged.

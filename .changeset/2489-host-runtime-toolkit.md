---
"@schlessera/brain-host-runtime": minor
"@schlessera/brain-ui-sdk": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

`@schlessera/brain-host-runtime` now exports everything both shipped backends use to run an agent in the host's Linux worker, with every type those signatures reach: the sandbox and launch, limits, output staging, turn temp, the inference relay, the outward-action gate and native-history removal. A new entry, `@schlessera/brain-host-runtime/worker`, has the part that code inside the worker needs. All of it is experimental until 1.0. `reportStrandedWorkerCleanup` accepts any backend's id. Behavior is unchanged.

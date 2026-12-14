---
"@schlessera/brain-ui-react": patch
---

Fixes `useServiceWorkerUpdates` missing a service-worker update takeover when the updated worker is already `installed` or `waiting` — or fires `controllerchange` over an existing controller — before `navigator.serviceWorker.register()` resolves, while continuing to hold reloads during active work and never reloading on first install (#4477).

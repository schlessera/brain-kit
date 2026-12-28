---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": patch
---

Breaking change for custom service worker scopes and test doubles. Add the message listener overload and clients.matchAll with window messaging to ServiceWorkerPolicyScope. The real worker global already provides both. Install no longer calls skipWaiting(). Use the matching useServiceWorkerUpdates hook so the waiting worker can confirm every open tab is idle before replacing cached chunks.

Work that starts busy withdraws a vote its tab has already given, and a force-reloaded tab without a controller now votes instead of always reporting that it is busy.

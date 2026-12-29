---
"@schlessera/brain-ui-react": patch
---

Clear the lost connection banner when the socket reconnects while the browser still reports itself offline, as it can beside a host on the same machine. Automatic checks otherwise stay paused while offline or hidden.

---
"@schlessera/brain-ui-react": patch
---

Pause connectivity, inbox, storage and transcription polls and elapsed labels while the app is hidden. Refresh elapsed time and connectivity on return and stop scheduled probes while offline.

A connection check whose response body times out, breaks off or is not a JSON object no longer counts as connected or clears the account. A late inbox answer no longer replaces a newer one or brings back an acknowledged item.

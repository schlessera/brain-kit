---
"@schlessera/brain-ui-react": patch
---

A Google read grant End or list read reports nothing once its sign-in has ended, also when it started while the auth lock was saving the owner's work, so neither writes a new `GOOGLE_READ_GRANT*` report to the connection store after its sign-in was lost (#5966). The grant list's per-root bookkeeping (the latest read per chat, Ends in doubt and the failures already reported) now belongs to one sign-in: after a sign-in loss and a same-account restore, a failure reported before the loss no longer suppresses the first report of its kind, and an End in doubt from before the loss is no longer settled by the first list read after it.

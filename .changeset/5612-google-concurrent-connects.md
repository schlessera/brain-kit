---
"@schlessera/brain-common": minor
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Two `brain google connect` runs into the same Google home can no longer leave one's token in use under the other's completed connection. One connect publishes into a home at a time: from its `connecting` marker to its last record removal it holds the home's connect lock (`.connect-lock.sqlite`, an empty file the kernel releases when the connect ends), and a second one waits up to 30 seconds, then stores nothing and refuses `connect_busy`, so the first one's token stays. A lock file that is not a private regular file, or not a lock, refuses `connect_lock_unusable`. The connection marker a completed connect publishes now names the token record it completes, and the host and `brain google status` keep Google closed as `connect_incomplete` when the token file holds another record; a marker published before this release names none and keeps working. A connect that finds its stored token replaced before it publishes (by an older release's connect, or a disconnect) publishes nothing and refuses `connect_overtaken`.

A connection marker that cannot be read, or holds nothing connect writes, now keeps Google closed for that home, reported as `connection_marker_unreadable` by `brain google status`, `GET /api/status` and Google tool refusals, instead of letting reads continue uncached. Every call reads the marker again, so Google opens once it reads again or a connect completes.

A connect whose connection marker cannot be written after the token was stored now says the new token was stored and to connect again, as the record-removal refusals do.

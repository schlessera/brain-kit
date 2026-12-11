---
"@schlessera/brain": patch
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

**A Gmail request now runs only with an access token of the connection it was admitted under (#5340).**

- Before, a reconnect of the Google home between a call's admission and its token load could send the admitted request with the new connection's token, for example after the same address was deleted and recreated as another Google account. A search could cross the change across up to 26 requests, and a hit read that then failed was recorded as an omission.
- On the host, each token load checks the token file's stored identity (email and subject) and the home's connection generation against those the call was admitted under. It checks before a cached token is used, a refresh starts or the token goes out. A mismatch refuses the request `unavailable` / `connection_changed` with nothing sent to Google, the OAuth token endpoint included. A new generation for the same identity refuses the same way, as does a call admitted while the generation could not be read. Before, such a call ran uncached and offered no cursor.
- A search whose hit reads cross a reconnect fails whole with `connection_changed`, and records none of its hits as omitted. A token Google rejects after a reconnect is not refreshed for the new connection.
- `brain google` reads and writes bind their tokens the same way, to the grant, account and connect time they started on. Before, a write that had passed its check under the write lock could still send with a token of a connection made after that check.

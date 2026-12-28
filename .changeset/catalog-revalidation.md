---
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-server": minor
---

Support If-None-Match, weak ETags and 304 responses on private catalogs and selected file and Activity reads after authorization. Negotiate zstd, gzip and deflate for bounded responses and return 406 before revalidation if the request excludes every available representation. Keep credentials and streams out of compression. The web UI's own session list refreshes use it, and a stored list is only ever confirmed for the login it was read with.

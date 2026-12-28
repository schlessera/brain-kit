---
"@schlessera/brain-ui-server": minor
---

Support If-None-Match, weak ETags and 304 responses on private catalogs and selected file and Activity reads after authorization. Negotiate zstd, gzip and deflate for bounded responses and return 406 before revalidation if the request excludes every available representation. Keep credentials and streams out of compression.

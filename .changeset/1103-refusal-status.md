---
"@schlessera/brain-scrape": patch
---

Keep the HTTP status when a refused or failed response breaks off while its body is read. `getJson`, `getPage` and `getText` report `HTTP N` with the read failure as `cause` instead of a bare connection error.

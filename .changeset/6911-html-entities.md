---
"@schlessera/brain-module-jobs": patch
---

Decode every HTML entity in job descriptions, not only the eight basic ones. `K&uuml;ste` is stored as `Küste`, so search and scoring find it. SimplyHired titles, companies and places are read the same way. Stored jobs follow the same rule as before: a description is corrected when the listing carries it, and one from a job page is kept.

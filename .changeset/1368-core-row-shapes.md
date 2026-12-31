---
"@schlessera/brain": patch
---

A damaged row in the search index is reported with the row and column it was found in, instead of reaching a search result, a graph answer or a captured note as a wrong value. The queries API answers `corrupt_index` for it, `brain validate` says when it could not check the index for drift, and `brain index --force` rebuilds the index. The rebuild keeps acknowledged silent edits and asset descriptions, writes damaged asset rows again from their files, and names an acknowledgement it could not read (#1368).

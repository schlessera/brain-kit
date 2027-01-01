---
"@schlessera/brain": minor
---

A damaged row in the search index is reported with the row and column it was found in, instead of reaching a search result, a graph answer or a captured note as a wrong value. The queries API (`@schlessera/brain/queries`) answers `corrupt_index`, not retryable, when a column it checks holds a value of the wrong storage type. It used to return such a value as data, leave it out or answer `unavailable_index`. An empty status or relevance is still returned as null, and a malformed index version still answers `incompatible_index`. `brain validate` says when it could not check the index for drift, and `brain index --force` rebuilds the index. The rebuild keeps acknowledged silent edits and asset descriptions, writes damaged asset rows again from their files, and names an acknowledgement it could not read (#1368).

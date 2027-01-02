---
"@schlessera/brain": patch
---

`brain maintain run` and `brain storage pack` now also measure the filesystem of the Git common directory, so packing is skipped with `packing_headroom` when packed refs would not fit there. An object store whose path ends in a space is measured, packed and cleaned instead of being reported as unknown.

---
"@schlessera/brain": patch
---

Asset scans and repository statistics agree with Git about tracked files. A force-tracked asset renamed only by case stays included where Git ignores case, a nested repository closes its folder only while Git would accept it, a parent repository's ignore rules no longer hide a brain's assets, and a tracked name that is not UTF-8 no longer stands for another file.

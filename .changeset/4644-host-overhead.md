---
"@schlessera/brain": patch
---

Asset discovery no longer opens a directory Git ignores as a whole, unless Git tracks something in it. An ignored directory that cannot be read no longer stops indexing.

---
"@schlessera/brain-module-jobs": patch
---

Store We Work Remotely titles, companies, locations, categories, tags and links as a reader sees them, such as `R&D` instead of `R&amp;D`, whichever way the feed writes them. The same job on another board is now recognised as a duplicate, and links with several parameters open correctly.

A job that is already stored keeps its id. Its title, company, location and links are corrected when it is listed again; its category and tags stay as they were first stored.

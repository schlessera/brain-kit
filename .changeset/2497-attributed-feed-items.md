---
"@schlessera/brain-scrape": patch
"@schlessera/brain-module-jobs": patch
---

Read feed items whose `<item>` tag carries attributes, such as `xml:base` or `rdf:about`. `parseRssItems` skipped them, so We Work Remotely would have been reported unreadable.

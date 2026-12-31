---
"@schlessera/brain-module-jobs": patch
"@schlessera/brain-scrape": patch
---

Keep tags and entities that a job description writes as text. A Remotely.de teaser no longer loses text such as `<Navigator>`, and `stripHtml` decodes `&amp;lt;` to `&lt;` instead of `<`. `parseRssItems` returns `description` as the HTML that was sent, also when the feed escapes it for XML instead of using CDATA, so We Work Remotely stores readable text either way. Its other fields are unchanged. The text of a stored job is corrected when its board lists it again. Its score changes when you run `brain jobs score --rescore`.

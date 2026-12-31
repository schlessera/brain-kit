---
"@schlessera/brain-module-jobs": patch
"@schlessera/brain-scrape": patch
---

Keep tags and entities that a job description writes as text. A Remotely.de teaser no longer loses text such as `<Navigator>`, `stripHtml` decodes `&amp;lt;` to `&lt;` instead of `<`, and We Work Remotely stores readable text when its feed escapes descriptions for XML instead of using CDATA.

A stored job is corrected when it is listed again only if the listing carries its description: RemoteOK, Remotive, Working Nomads, We Work Remotely, BuiltIn and featured Remotely.de cards. A description that came from a job page is kept as it was stored. Scores change when you run `brain jobs score --rescore`.

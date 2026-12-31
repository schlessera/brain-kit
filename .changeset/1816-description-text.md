---
"@schlessera/brain-module-jobs": patch
---

Keep tags and entities that a job description writes as text. A Remotely.de teaser no longer loses text such as `<Navigator>`, `&amp;lt;` is stored as `&lt;` instead of `<` on every board, and We Work Remotely stores readable text when its feed escapes descriptions for XML instead of using CDATA. SimplyHired titles, companies and places are decoded the same way.

A stored job is corrected when it is listed again only if the listing carries its description: RemoteOK, Remotive, Working Nomads, We Work Remotely, BuiltIn and featured Remotely.de cards. A description that came from a job page is kept as it was stored. Scores change when you run `brain jobs score --rescore`.

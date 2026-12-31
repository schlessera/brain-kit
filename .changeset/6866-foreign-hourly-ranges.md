---
"@schlessera/brain-module-jobs": patch
---

Read a pay range in another currency again (`EUR 75 - 90 per hour`) in the shared salary parser, and refuse one that names two currencies or whose separator can be a decimal comma (`EUR 75,50 - 90,50`). The boards that store dollar pay still take dollars only, and now also recognise another currency written in lower case (`$75 - $90 cad per hour`), which was labelled USD.

Pay that a page pads with long runs of whitespace no longer stalls the scrape. It is still stored as the page shows it.

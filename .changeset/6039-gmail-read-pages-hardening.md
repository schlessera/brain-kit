---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
"@schlessera/brain": patch
---

Gmail reads in pages hold to their rules at their edges (#6039). While any label is hidden, a thread page reads the labels of a message too large to read (`MINIMAL`) before it names that message in `message_refusals`: a hidden label hides the whole thread `not_found`, as it does when the read succeeds. A message read whose headers, labels and attachment list leave no room for any of its body refuses `too_large` / `result_budget`, and names `view: "structured"` when that read fits, so a message read never answers a `next_body_offset` equal to its `body_offset`. A `body_offset` inside a surrogate pair starts at the pair, and the result's `body_offset` says where it started. A search's own hit reads ask Google's approval as thread reads that belong to the search, on its first page as on a later one: the search answers their Allow once, the answered record names a thread read, and a card raised where Google offers no Allow once names thread reads in its Always choices. `brain google gmail read` and `search` hold each result to the 40,000-character budget as they print it, pretty and with its escapes, so a body of line separators is cut shorter and continues from where the printed body stopped.

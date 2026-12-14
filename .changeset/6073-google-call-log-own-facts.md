---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": patch
---

A Gmail log line names Google's HTTP status and an oversized answer's bytes on every path that meets them (#6073): the message body display route's refusal, a Gmail write's refusal or failure for a 401, 408 or 5xx answer to its request or to one of its reads, and a thread page that shows a message Google answered over the size cap, which writes one `Google call refused: brain_google_gmail_read too_large/output_too_large` line for that message read (`gmail.message.get`) while the page returns. Each line names only its own request's answer: a target read and the label read beside it never trade statuses or byte counts. The Google MCP connection's `answered` callback is told each refused answer's facts under the refusal object the call fails with. Neither fact reaches a tool result, the route's answer or the model. A Gmail undo that fails on its claim, reservation, dispatch or record names only the error's class (`Google undo claim failed: Error`), never its text, beside the route's one fixed line for the refusal.

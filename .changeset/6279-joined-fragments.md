---
"@schlessera/brain-ui-server": minor
---

Streamed answers use fewer WebSocket frames (#6279). The first fragment of a text is still sent at once. Fragments of the same text, thinking or tool input that follow within 25 ms are joined into one frame per connection, and any other frame sends the waiting text first, so order and content do not change. A `turn_journal` frame identical to the last one a connection received for that chat is no longer repeated.

---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

The chat's Gmail components draw a page of a thread and a slice of a long body (#6040). `GmailThread` takes `listed`, how many messages the thread lists, and `refused`, the page's messages too large to read (`GmailRefusedMessage`): when the thread lists more messages than the page shows, its head says "3 of 12 messages", and each refused message is its own line under the messages, "— A message from Penelope was too large to read.", with the sender in an untrusted field in the content view and no sender in the structured view; a message refused only for want of room in this read (`GmailRefusedMessage` `cause: "no_room"`) says it "did not fit in this read" instead. A refused message never opens. A page that holds the whole thread with nothing refused draws as before. `GmailMessage`'s `untrusted.bodyOffset` says where a body slice starts: a slice past the body's start names the characters Brain read ("Brain read characters 22,001 to 46,000 of 49,152."), whether the body goes on after it or not, and its rest counts from where it ends.

A Gmail thread read's card passes `messages_listed` and `message_refusals` to `GmailThread`, with each refused message's sender from the listing in the content view, and the tool row's summary counts every message the thread lists ("thread · 12 messages"). A message the thread only lists is counted, never drawn. A message read's `body_offset` reaches the kit, and a body whose result has a `next_body_offset` is drawn as cut.

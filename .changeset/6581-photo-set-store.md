---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

The host stores a photo set: any number of photos, taken one after another, as one attachment of a message (#6581). A set belongs to its draft from its first photo, so an unfinished capture survives a reload, a crash and the one-hour cleanup of unused uploads. Photos are added and deleted one at a time while the set is open, and a repeated upload stores the photo once. A finished set is sent, retried and handed off like any other attachment; if a photo is missing or damaged, the refusal names it by number. If a set is changed while its message is being sent, the message is refused instead of being sent with the old photos. A set counts as one of a message's 10 attachments and has its own limit of 150,000,000 bytes, apart from the 50,000,000 of the others. Hosts say so with the `photoSets` capability and `attachmentLimits.maxPhotoSetBytes`, and `AttachmentFile` gains the `photo-set` kind and `photoSet`. There is no user interface for it yet. Deleting a chat now also releases its attachments, of every kind, so files that no other chat or draft uses are removed after seven days, and it clears the text of the chat's unsent messages.

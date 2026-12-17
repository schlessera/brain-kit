---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
---

A handoff carries the source chat's attached files (#5708). The handoff sheet lists the files the source chat's user messages attached, all checked by default with their name, kind and size, and the new chat's first message carries the checked ones. Assistant output and scratch files are never listed.

`chat_message.handoff` adds the optional `attachmentRefs` (`{ kind: "attachment", fileId }`, at most 10). The host carries a file only when a message of the source chat references it, the requesting account uploaded it, it is still stored and its bytes are unchanged. The new chat then admits it as it would a composer attachment: the message limits apply, and a file with a reader goes only to a profile whose backend offers `read_attachment`. Any failure refuses the handoff with `HANDOFF_REJECTED` before a chat exists; a missing file is named. The destination references each carried file itself, so its turns can read them, and a repeated `handoffId` attaches nothing again. Pending approvals, grants and running work still never transfer.

`@schlessera/brain-ui-kit` adds `HandoffAttachmentList`, the sheet's checkbox list of attached files.

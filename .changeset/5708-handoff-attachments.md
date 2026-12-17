---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-kit": minor
---

A handoff carries the source chat's attached files (#5708). The handoff sheet lists the files the source chat's user messages attached, all checked by default with their name, kind and size, and the new chat's first message carries the checked ones. Assistant output and scratch files are never listed.

`chat_message.handoff` adds the optional `attachmentRefs` (`{ kind: "attachment", fileId }`, at most 10). The host carries a file only when a message of the source chat references it, the requesting account uploaded it, it is still stored and its bytes are unchanged. The new chat then admits it as it would a composer attachment: the message limits apply, and a file with a reader goes only to a profile whose backend offers `read_attachment`. Any failure refuses the handoff with `HANDOFF_REJECTED` before a chat exists; a missing file is named. The destination references each carried file itself, so its turns can read them, and a repeated `handoffId` attaches nothing again. If the reference write fails, the next read of the file or Retry writes it again from the destination's durable records. A destination that routing moves to another backend, because the chosen profile is gone, admits the files again. `server_hello.capabilities.handoffAttachments` advertises the feature, and the sheet lists and sends attachments only to a host that advertises it. A client now keeps an attachment kind or reader it does not know instead of dropping the message's whole file list. Pending approvals, grants and running work still never transfer.

`@schlessera/brain-ui-kit` adds `HandoffAttachmentList`, the sheet's checkbox list of attached files.

`read_attachment` now refuses an original whose path the turn's provider masks hide from its model provider (#6383), as every other host read already does. A carried track travels as its path only, without its parsed coordinates.

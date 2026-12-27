---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A pending follow-up's text can be changed before the agent receives it (#6571). Each message in the list of pending follow-ups has an edit button that opens its text in place, with Save and Cancel. While it is open, the host holds that message and the ones behind it, for up to two minutes after the last typing, so the agent never takes a half-changed text. A forgotten edit lets the queue go on with the last saved text. Every open tab and device sees the wait and the new text. If the message was sent or changed elsewhere in the meantime, your text is kept and can be moved to the composer or saved again. On the wire this is `follow_up_hold`, `follow_up_replace`, `follow_up_release` and `follow_up_text`, under the `followUpActions` capability. In the kit, `PendingFollowUps` takes `onEdit`, `edit` and `waiting`.

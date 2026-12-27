---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A pending follow-up can be deleted before the agent receives it (#6568). Until now, a message queued behind a running turn could only be dropped by stopping the turn. Tapping a pending pill now opens the list of pending follow-ups, for one as well as for many, and each has a delete button. The host decides: the row reads "Deleting…" until the host confirms, and if the agent already has the message, the app says so. Every open tab and device of the account sees the change. On the wire this is `follow_up_withdraw`, answered by `session_queue` or `follow_up_refused`, for clients and hosts that both declare `followUpActions`. In the kit, `PendingFollowUps` takes `onDelete`, `notice` and `onNoticeDismiss`, and `IconButton` takes `busy`.

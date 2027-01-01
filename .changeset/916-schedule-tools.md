---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

A new chat can create, list and cancel scheduled tasks when the server sets `BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS`. `schedule_task`, `list_scheduled_tasks` and `cancel_scheduled_task` use the same store as `brain schedule`: the turn's own principal is the creator, and the operator approves each exact task on a card, which shows the whole request in the chat and on the Activity page. Voice cannot use them, existing chats do not gain them, and stored tasks still do not run. `DeploymentCapability` gains `"schedules"`, and `UNNAMED_DEPLOYMENT_CAPABILITIES` names what a session carries when nothing chose its set. A turn with masked folders is refused all three, because stored prompts and results may quote a masked document. A retry from a device in another time zone returns the same task. Migration 140 lets a stored approval record that it was given on a chat's card.

---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

An unsent message keeps its file names and its photo set after a reload or on another device. Open the set from its row to see the photos. A missing file is marked separately. The delete question counts photos, and a message queued on another device shows its files as soon as its turn starts. Hosts supply optional `DraftSnapshot.files` and `QueuedFollowUpView.attachmentFiles` records for these views (#6626).

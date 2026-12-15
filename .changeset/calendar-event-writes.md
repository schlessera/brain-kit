---
"@schlessera/brain": minor
"@schlessera/brain-common": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

Hosted Calendar can create and edit no-guest events with a fresh owner approval for each change. Connect with `brain google connect --write` to grant the enabled services their own write scopes. Calendar edits recheck the complete event after approval. Eligible journal entries support a separate approval to remove the new event or restore the edited fields. Check Google before trying again if a reply is lost (#4226).

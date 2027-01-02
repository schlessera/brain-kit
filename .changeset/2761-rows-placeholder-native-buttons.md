---
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

Migrate `ListRow` (standard row and pill), `QueueItemRow`, and `Placeholder` retry actions to native `<button type="button">` elements; render `ListRow`'s decorative trailing `Toggle` and `actionLabel` as presentation-only markup and warn in development when an actionable `ListRow` receives interactive trailing content.

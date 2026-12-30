---
"@schlessera/brain": patch
"@schlessera/brain-geo": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-ui-server": patch
---

Removed private entries that no other package imports: `@schlessera/brain/internal/read-definitions`, `@schlessera/brain-geo/internal` and `@schlessera/brain-backend-claude/internal`. `createUiDb` left `@schlessera/brain-ui-server/internal`. These entries never carried a compatibility promise. Use `@schlessera/brain/read-definitions` and `@schlessera/brain-geo` for the names that are public.

---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

The photo viewer says a photo is gone only when the host says so. A photo that failed to load for another reason, such as the connection, says that and offers Try again. A thumbnail that did not load is marked and keeps its number. `SentPhoto` gains the optional `failed` (#6625).

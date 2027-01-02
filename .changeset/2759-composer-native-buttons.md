---
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

Migrate Composer's six actionable controls (stop, send, hold-to-talk mic, provider chip, attach/mic icon button, and recall remove) to native `<button type="button">` elements; keep unavailable Send focusable and described by its reason while ignoring activation.

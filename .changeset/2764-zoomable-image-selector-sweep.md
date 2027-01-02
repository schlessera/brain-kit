---
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
---

Wraps `ZoomableImage` previews in a native `<button type="button">` instead of placing `role="button"` on `<img>`, completes the remaining `[role="button"]` selector sweep across `ui-kit` and `ui-react` tests/stories, and records the D55 addendum in `docs/decisions/native-actionable-controls.md` (#2764).

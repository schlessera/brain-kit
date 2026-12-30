---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-geo": minor
---

SVG and BMP files attached to a message now reach the model as an image beside the unchanged original. The host draws an SVG in a bounded child process that runs no script and loads nothing from outside the file (`GET /api/attachments/:fileId/preview`). A file it can't draw is sent without a preview, and its chip says so. SVG originals are now stored as `kind: "image"`; `read_attachment` still returns their source.

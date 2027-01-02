---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-ui-sdk": minor
---

SVG and BMP files attached to a message now reach the model as an image beside the unchanged original. The host draws an SVG in a bounded child process that runs no script and loads nothing from outside the file (`GET /api/attachments/:fileId/preview`). A file it can't draw whole, because it refers to something outside itself, holds a picture that can't be decoded or HTML with nothing in its place, or uses a style, a filter or a marker the renderer doesn't draw as a browser does, is sent without a preview, and its chip says so. SVG originals are now stored as `kind: "image"`; `read_attachment` still returns their source, and new messages tell the agent so.

---
"@schlessera/brain-ui-kit": minor
---

The kit has the screens for taking many photos in a row (#6583). `PhotoCapture` is the camera screen: a live picture with a shutter, a running count, the newest photo and one notice at a time. `PhotoSetViewer` shows the numbered photos of a set, before sending with Delete and Retry, and after sending with a field to go to a number. `PhotoSetItem` is the set in the composer: one item of one height for any number of photos. They take props and callbacks only, so the app supplies the camera, the uploads and the numbers. `AttachmentRow` takes an optional `preview` picture, `ImageEditorFrame` takes optional `capture` slots, and the icons gain `camera`, `camera-off` and `torch`. Existing components look and behave as before.

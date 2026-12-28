---
"@schlessera/brain-ui-react": minor
---

The web UI can turn a camera photo into a small file that keeps fine detail (#6582). It is the first part of photo capture, and nothing on screen uses it yet. A 12-megapixel photo becomes a JPEG of at most 2,576 px on its long side, about 0.9 MB instead of 4.7 MB, upright and without the camera's position and device data. The work runs in a worker, or on the page where the browser has no worker canvas. A picture that cannot be read, is incomplete or came out black is reported as an error.

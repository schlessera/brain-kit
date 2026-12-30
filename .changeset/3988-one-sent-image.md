---
"@schlessera/brain-ui-react": minor
---

A sent image is one row in the transcript instead of a thumbnail beside a file row. The row opens the preview, and "Open original" and "Download original" are in the viewer. An image that the host gives only as a download, such as HEIC or SVG, has only "Download original". The two are matched by the original's id only, so two images with the same name stay apart. An image without its original, or an original without its preview, keeps its own display. The row of an SVG also says what the agent read of its source (#3988).

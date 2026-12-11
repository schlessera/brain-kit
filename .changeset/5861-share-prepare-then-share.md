---
"@schlessera/brain-ui-react": patch
---

Sharing from the file viewer and the image viewer no longer falls back to a download when the file takes longer to prepare than the browser allows after a click (#5861). A large file, a PDF, an image (original or optimized) and a Markdown or HTML render are now prepared first, with progress on the option where the size is known ("Preparing 12 MB / 48 MB"). If the click's activation is still live when the file is ready, the share sheet opens at once, as before. If it has lapsed, the option reads "Ready — tap to share" and the next click opens the share sheet with the prepared file. The prepared file is kept while the viewer shows the same file, so sharing it again fetches nothing, and it is dropped when the viewer closes or shows another file. A share the browser refuses with `NotAllowedError` never starts a download on any surface; Download stays its own control, and a platform that cannot share files at all still downloads.

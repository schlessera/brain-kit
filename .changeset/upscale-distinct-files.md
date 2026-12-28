---
"@schlessera/brain-module-images": patch
---

`brain image upscale` now checks for outputs that would overwrite an input or another output before requesting images, including through directory aliases. It adds or corrects the extension of `--out` and reports the rename.

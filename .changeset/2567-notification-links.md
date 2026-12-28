---
"@schlessera/brain-ui-sdk": minor
---

Prefer focused or visible controlled windows for notification taps and open the deep link separately if navigation fails. Structural window clients can optionally report their id, focus and visibility.

Navigate the window before focusing it. Chromium lets a tap focus or open a window only once, so focusing first left a failed navigation unable to open the link.

---
"@schlessera/brain-ui-react": patch
---

Below 480 px the shell's lazy command palette clears a programmatic open itself and no longer fetches the palette chunk. Since the palette body became a deferred chunk, the phone guard ran only once that chunk had loaded, so the UI store reported an open palette on a phone until then, and an offline load failure could draw the palette's error dialog there (Refs #6522).

---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-sdk": minor
---

A turn that waits behind startup checkpoint deletions which keep failing is refused after 60 seconds with the new failure class `startup_release_stalled`, instead of waiting without end. A deletion that is only slow never refuses a turn.

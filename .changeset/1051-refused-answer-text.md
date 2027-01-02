---
"@schlessera/brain-ui-react": patch
---

Keep both texts when a typed or spoken answer cannot be saved after all. The answer returns to the draft it came from, as it was written, beside anything written there meanwhile. It no longer replaces newer text, moves to another chat's draft, or appears after signing out. If the browser's own lock fails, the card says "Not saved" instead of staying at "Saving".

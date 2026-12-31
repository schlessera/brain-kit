---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

The listing of a chat's recorded Google changes gains `withheld: true` while Google is disconnected, or cannot be checked, and an undo or a Calendar review is held back for it. An open turn journal then reads the listing again until Google can be checked, so the undo or review comes back by itself. A confirmed Calendar change still reads as confirmed meanwhile. An undo pressed in a turn journal that was already open keeps its answer on that row while the undo is held back, instead of the button leaving without a word.

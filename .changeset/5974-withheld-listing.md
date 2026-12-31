---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
---

The listing of a chat's recorded Google changes gains `withheld: true` while Google is disconnected, or cannot be checked, and an undo or a Calendar review is held back for it. An open turn journal then reads the listing again until Google can be checked, so the undo or review comes back by itself. A confirmed Calendar change still reads as confirmed meanwhile. An undo pressed in a turn journal that was already open keeps its refusal on that row when the listing then leaves the change out, instead of the button leaving without a word. It leaves once the listing has shown the change undone or used by another undo. The Google reads its answer named are not kept there, since the change may have been deleted.

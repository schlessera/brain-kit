---
"@schlessera/brain-ui-kit": minor
---

New chat policy inner views for `ChatPolicyPanel`: `PolicyInnerView`, `PolicyHostDetail` and `PolicyRuleScreen`. A host's detail draws its source, label and one sentence, facts only when given, the occurrences with a glyph and its word, an optional repeat count and Show, a reason when given, and up to two actions whose labels and disabled state the consumer sets. The rule screen draws the scopes as nested boxes in one radio group whose arrow keys skip a disabled scope, which says why; up to two switches named and described by their text; the "This will" lines; an optional warning and not-confirmed line; and Save. `ChatPolicyPanel` gains optional `view`: an inner view drawn in place of the overview, whose Back restores the overview's scroll position and returns focus to the row it was opened from. Without it the panel draws exactly as before.

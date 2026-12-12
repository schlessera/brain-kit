---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A Gmail undo shows the Google read requests it answered (#5774). When Google asks to approve a read while an owner's Undo runs, the undo's result names each one, whether the undo ran or was refused: Google's read tool, the message, thread or draft id the read named, Allow once or declined, the host's reason, and whether an Allow once was withheld before it left (`GoogleUndoAnsweredRead`, the optional `reads` of `GoogleUndoResult` in `@schlessera/brain-ui-sdk/protocol`). The used inverse keeps them with its undo record, so the chat's inverse listing returns them on its entry and, for an undo whose outcome is unknown, on its unknown change, and a journal opened later still shows them. They hold ids and host reason tokens only, never Google's dialog text. The turn journal draws them under the undo's row, a reversible call's or an escalated draft update's receipt's, one answered line each in the look of Google's answered reads: allowed with the change, not allowed, or withheld (`GoogleCallUndo.reads` and `GoogleUndoAnsweredRead` in `@schlessera/brain-ui-kit`). `GoogleReadAnsweredLine` takes a declined entry (`GoogleReadAnsweredEntry.declined`) and a request with no choices.

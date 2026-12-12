---
"@schlessera/brain-common": minor
"@schlessera/brain-ui-server": minor
---

The owner's Undo click is the consent for exactly that undo (#4217). When Google asks to confirm the undo's own write, with the same tool and arguments the undo sent, the host answers Allow once, once for that request; when Google asks to approve a precondition read of the undo's own targets (its messages or its draft, and a target's own thread while the policy hides labels), it answers Allow once, once each, while the undo reads its precondition. The owner's Undo click also approves a draft update's read-back of its own draft, once, when Google asks, so the undo can confirm what it restored (#5599). Anything else Google asks during the undo is declined. Nothing read this way reaches a model, and the undo's `google_call` audit event records each answer with `answeredBy` `undo`. Google's confirmation of a write names the request's own arguments to the caller (`McpWriteConfirmation.arguments` in `@schlessera/brain-common/internal/google-mcp`). The `google_inverses` table records an undo's `undoing` and `undone` states (migration 114).

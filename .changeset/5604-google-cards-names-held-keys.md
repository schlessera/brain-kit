---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

Brain's training warning and note card take Enter and Space once per press, as Google's read card does: a held key's repeats, or a key pressed inside a composition, no longer answer them (#5604). In the Actions pane and in the transcript, both are groups named as the card while they ask and by their outcome once they settle, so focus that comes back to one after a refused press is announced as that card. `GoogleReadApprovalCard` takes an optional `withheld: { reason }` (additive): it draws an allowing answer chosen on the card that never reached Google as withheld, in the words an answered request's line uses, with the host's reason as its cause. On a narrow answered-request line, "Google asked to …" is cut before the outcome, and an outcome wider than the whole line, such as a session grant's run with one answer withheld beside End grant, wraps onto a second line, so "withheld" or what answered always shows whole.

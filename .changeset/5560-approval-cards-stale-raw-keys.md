---
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": patch
---

Approval cards are harder to answer by mistake. In the chat and on the Actions pane, an answer goes only to the request its card showed: one that lands after the card was answered, while its answer is on its way, or after the request changed in any way (its revision, its tool, its kind or its input) sends nothing, so a double press sends one answer, and neither an Allow nor a refusal reaches a request it was not shown for. The chat's network approvals follow the same rule. The same request raised again is still answered, whatever order its input's fields arrive in. When a refused press's card is redrawn as a different request, focus stays on the card instead of falling to the page.

Single-key answers, and Enter and Space on an approval card's buttons, ignore a held key's repeats and keys typed into an input method's composition, so holding a key answers only the focused card, once. A pane network card's printed `a` hint names the choice `a` makes.

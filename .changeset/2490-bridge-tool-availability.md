---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

`@schlessera/brain-ui-sdk/server` exports `bridgeToolAvailabilityRefusal`, the check that keeps visual and interactive bridge tools out of voice turns and turns with nothing to answer a card, with the lists it reads. Both shipped backends now use this one check, and a third-party backend can too. It is experimental until 1.0. Which tools are refused is unchanged.

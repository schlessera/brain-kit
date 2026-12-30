---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
"@schlessera/brain-ui-react": patch
---

`@schlessera/brain-ui-sdk/protocol` now exports `stateRoomEligible`, which says whether a turn's result may report how full its conversation is. `@schlessera/brain-ui-sdk/server` now exports `resolveReverseGeocodeConfig` and `REVERSE_GEOCODE_ENV_VARS`, the location tool's geocoding settings and their environment variables. Both shipped backends and the chat interface use them in place of their own copies. They are experimental until 1.0; variable names, defaults and behavior are unchanged.

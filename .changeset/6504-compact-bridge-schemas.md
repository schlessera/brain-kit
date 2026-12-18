---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
---

New Claude sessions list compact `show_block`, `ask_user_form` and `ask_user_list` schemas (#6504). Each accepts exactly what the original accepts; only where the prose sits changes. A new chat's first request carries the three tools in 18,767 bytes instead of 24,320. `show_block`'s per-kind rules now ride on each kind's variant, so the model receives all of them: the runtime cuts a tool description at 2,048 characters, and the original description lost every rule from the middle of `trend` on. The form is chosen when a session is created and retained with it, so a session created before keeps its original tool bytes on resume, as do autonomous runs and the Pi backend.

Additive: `@schlessera/brain-ui-sdk` exports `COMPACT_SHOW_BLOCK_DESCRIPTION`, `COMPACT_SHOW_BLOCK_INPUT_SCHEMA`, `COMPACT_ASK_USER_FORM_DESCRIPTION`, `COMPACT_ASK_USER_FORM_INPUT_SCHEMA`, `COMPACT_ASK_USER_LIST_DESCRIPTION` and `COMPACT_ASK_USER_LIST_INPUT_SCHEMA`; the original constants are unchanged.

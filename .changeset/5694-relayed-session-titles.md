---
"@schlessera/brain-backend-claude": patch
---

A new hosted Claude chat now gets Claude's generated title instead of the start of its first message (#5694). Relayed turns pin `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which also switched off the runtime's automatic title helper, so the backend now asks for the title explicitly with the runtime's `generate_session_title` request, through the turn's inference relay. The request starts with a new session's first turn, sends at most the first 2,000 characters of the user's prompt, saves the result as the runtime's AI title (a later rename still wins), and never fails the turn: without it the chat keeps its first prompt as title. Resumed, autonomous and direct turns are unchanged, and the relayed turn still opens no other connection.

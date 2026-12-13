---
"@schlessera/brain-backend-claude": patch
---

A Claude turn that writes its answer and then ends on a `show_block` call shows the answer once (#6030). The Claude runtime asks the model to continue when a turn's closing response has no text, and the model then wrote the answer again. Every turn's runtime now gets `CLAUDE_CODE_TERMINAL_MCP_TOOLS` naming `mcp__brain-ui__show_block`, so a block that was drawn counts as the turn's visible output; a refused `show_block` call, or a turn ending on any other tool, is still asked to continue. Nothing the model is sent changes: the variable reaches no request.

---
"@schlessera/brain-backend-claude": patch
---

A Claude turn that writes its answer and then ends on a `show_block` call shows the answer once (#6030). The Claude runtime asks the model to continue when a turn's closing response has no text, and the model then wrote the answer again. Every turn's runtime now gets `CLAUDE_CODE_TERMINAL_MCP_TOOLS` naming `mcp__brain-ui__show_block`, added to any names the turn's environment already holds, so a block that was drawn in the turn counts as its visible output; a turn whose only `show_block` call was refused, or that drew no block, is still asked to continue. No tool, schema or system prompt changes, and the variable reaches no request; the model is no longer sent the continuation prompt or its repeated answer.

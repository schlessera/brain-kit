---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
---

**Breaking:** an `AgentBackend` must declare `bridgeToolPrefix: string | null`, what its runtime puts in front of each bridge tool's name (`""` for bare names, `null` for no bridge tools). The registry refuses a backend without it. `ToolAdapter` is removed, and `visibleToolName`, `BRIDGE_TOOL_POSTURE.visibleName`, `BRIDGE_TOOL_POSTURE.allowedTools` and `bridgeContractForToolName` take that prefix instead of `"claude"` or `"pi"`: pass `BRIDGE_MCP_PREFIX` or `""`. A call that still passes an old id compiles and produces a wrong name, so search for them. A third backend's bridge tools now get their cards, history and safety classification without a change to brain-kit. The names Claude and pi use do not change.

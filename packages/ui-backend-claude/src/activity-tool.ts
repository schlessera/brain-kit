import {
  BRIDGE_MCP_PREFIX,
  QUERY_ACTIVITY_DESCRIPTION,
  QUERY_ACTIVITY_INPUT_SCHEMA,
  QUERY_ACTIVITY_TOOL_NAME as SHARED_TOOL_NAME,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import type {
  ActivityQuery,
  ActivityQueryResult,
  BackendBridge,
} from "@schlessera/brain-ui-sdk/server";
import { BRIDGE_TOOL_POSTURE, handleQueryActivity } from "@schlessera/brain-ui-sdk/server";

export type ActivityQueryHandler = (query: ActivityQuery) => Promise<ActivityQueryResult>;

export function createActivityQueryTool(handler: ActivityQueryHandler) {
  return tool(
    SHARED_TOOL_NAME,
    QUERY_ACTIVITY_DESCRIPTION,
    QUERY_ACTIVITY_INPUT_SCHEMA.shape,
    async (input) => {
      try {
        const parsed = QUERY_ACTIVITY_INPUT_SCHEMA.parse(input);
        const text = await handleQueryActivity(parsed, { queryActivity: handler } as BackendBridge);
        return { content: [{ type: "text" as const, text }] };
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: err instanceof Error ? err.message : "query_activity failed",
            },
          ],
          isError: true,
        };
      }
    },
  );
}

export { QUERY_ACTIVITY_DESCRIPTION, QUERY_ACTIVITY_INPUT_SCHEMA };

/** The exact MCP-prefixed tool name Claude sees in the stream. */
export const QUERY_ACTIVITY_TOOL_NAME = BRIDGE_TOOL_POSTURE.visibleName(
  SHARED_TOOL_NAME,
  BRIDGE_MCP_PREFIX,
);

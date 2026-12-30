import { BRIDGE_MCP_PREFIX } from "@schlessera/brain-ui-sdk/tool-contracts";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import {
  COMPACT_SHOW_BLOCK_DESCRIPTION,
  COMPACT_SHOW_BLOCK_INPUT_SCHEMA,
  SHOW_BLOCK_DESCRIPTION,
  SHOW_BLOCK_INPUT_SCHEMA,
  SHOW_BLOCK_TOOL_NAME as SHARED_TOOL_NAME,
} from "@schlessera/brain-ui-sdk/server";
import { BRIDGE_TOOL_POSTURE, handleShowBlock } from "@schlessera/brain-ui-sdk/server";

/**
 * `show_block` needs no handler from the host: the block is data the model
 * authored and the surface draws it. The tool validates the argument and
 * echoes it as the payload the client renders, so a call that fits the
 * schema is exactly what appears in the answer.
 *
 * `compact` lists the compact schema a session retained (#6504); it accepts
 * exactly what the original accepts. Without it the original bytes are kept.
 */
export function createShowBlockTool(compact = false) {
  const schema = compact ? COMPACT_SHOW_BLOCK_INPUT_SCHEMA : SHOW_BLOCK_INPUT_SCHEMA;
  return tool(
    SHARED_TOOL_NAME,
    compact ? COMPACT_SHOW_BLOCK_DESCRIPTION : SHOW_BLOCK_DESCRIPTION,
    schema.shape,
    async (input) => {
      try {
        const payload = handleShowBlock(schema.parse(input));
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text" as const,
              text: err instanceof Error ? err.message : "show_block failed",
            },
          ],
          isError: true,
        };
      }
    },
  );
}

export { SHOW_BLOCK_DESCRIPTION, SHOW_BLOCK_INPUT_SCHEMA };

/** The exact MCP-prefixed tool name Claude sees in the stream. */
export const SHOW_BLOCK_TOOL_NAME = BRIDGE_TOOL_POSTURE.visibleName(
  SHARED_TOOL_NAME,
  BRIDGE_MCP_PREFIX,
);

/** The runtime variable naming the MCP tools whose result is a turn's visible output. */
export const TERMINAL_MCP_TOOLS_ENV = "CLAUDE_CODE_TERMINAL_MCP_TOOLS";

/**
 * Adds `show_block` to the runtime's terminal MCP tools (#6030), keeping any
 * names the turn's environment already holds. The Claude runtime asks the
 * model to continue ("Your previous response had no visible output") when a
 * turn's closing response has no text, unless a successful result of a tool
 * this variable names is in the current turn since the last ordinary user
 * message. A turn that wrote its answer, then ended on `show_block`, was
 * otherwise asked again and wrote the answer twice. A turn whose only
 * `show_block` call was refused still counts as no output. The runtime also
 * reads a named tool's `text` input for its background classifier;
 * `show_block` has none. The variable reaches no model request.
 */
export function withShowBlockTerminal(env: Record<string, string | undefined>): void {
  const names = (env[TERMINAL_MCP_TOOLS_ENV] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.includes(SHOW_BLOCK_TOOL_NAME)) names.push(SHOW_BLOCK_TOOL_NAME);
  env[TERMINAL_MCP_TOOLS_ENV] = names.join(",");
}

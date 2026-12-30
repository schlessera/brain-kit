/**
 * Which of brain-ui's own bridge tools a streamed tool call is. The names come
 * from the SDK's tool contracts and the prefix from the backend that ran the
 * call (`BackendInfo.bridgeToolPrefix`), so the timeline, history
 * reconstruction and per-tool rendering all agree.
 */

import {
  ASK_USER_FORM_TOOL_NAME,
  ASK_USER_LIST_TOOL_NAME,
  ASK_USER_RANK_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  BRIDGE_MCP_PREFIX,
  bridgeToolNameFor,
  SHOW_BLOCK_TOOL_NAME,
} from "@schlessera/brain-ui-sdk/tool-contracts";

/** Pre-rename MCP server prefix, still present in resumed transcripts. */
export const LEGACY_MCP_PREFIX = "mcp__brain_ui__";

/** What names a tool: the streamed name, and the bridge tool its backend's prefix makes it. */
export interface NamedTool {
  name: string;
  /** See `ToolCallView.bridgeTool`. */
  bridgeTool?: string | null;
}

/**
 * The bridge tool a name spells by itself: the bare name, or the current or
 * legacy `brain-ui` MCP one. Exact, never a suffix. It is what recognizes a
 * historical transcript and a host that sends no prefix.
 */
function spelledBridgeTool(name: string): string | null {
  return (
    bridgeToolNameFor(name, "") ??
    bridgeToolNameFor(name, BRIDGE_MCP_PREFIX) ??
    bridgeToolNameFor(name, LEGACY_MCP_PREFIX)
  );
}

/** The canonical bridge tool a call is, or null. */
export const bridgeToolOf = (tool: NamedTool): string | null =>
  tool.bridgeTool === undefined ? spelledBridgeTool(tool.name) : tool.bridgeTool;

/**
 * The `bridgeTool` a call of `name` carries on a backend declaring `prefix`:
 * undefined where the spelling already gives the same answer, or where no
 * prefix is known. The legacy spelling belongs to the backend that declares
 * the prefix which replaced it.
 */
export function declaredBridgeTool(
  name: string,
  prefix: string | null | undefined,
): string | null | undefined {
  if (prefix === undefined) return undefined;
  if (prefix === BRIDGE_MCP_PREFIX && name.startsWith(LEGACY_MCP_PREFIX)) return undefined;
  const declared = bridgeToolNameFor(name, prefix);
  return declared === spelledBridgeTool(name) ? undefined : declared;
}

export const isAskUserTool = (tool: NamedTool): boolean =>
  bridgeToolOf(tool) === ASK_USER_TOOL_NAME;

/** An `ask_user_list` call (#583). */
export const isAskUserListTool = (tool: NamedTool): boolean =>
  bridgeToolOf(tool) === ASK_USER_LIST_TOOL_NAME;

/** A ranking exchange. */
export const isAskUserRankTool = (tool: NamedTool): boolean =>
  bridgeToolOf(tool) === ASK_USER_RANK_TOOL_NAME;

export const isAskUserFormTool = (tool: NamedTool): boolean =>
  bridgeToolOf(tool) === ASK_USER_FORM_TOOL_NAME;

const ASK_EXCHANGE_TOOLS = new Set<string | null>([
  ASK_USER_TOOL_NAME,
  ASK_USER_LIST_TOOL_NAME,
  ASK_USER_RANK_TOOL_NAME,
  ASK_USER_FORM_TOOL_NAME,
]);

/**
 * A call that opens an ask exchange: a question, list, ranking or form. All
 * consume `ChatMessage.askUserExchanges` in call order, so the transcript
 * must count them together or a list card would take a question's slot.
 */
export const isAskExchangeTool = (tool: NamedTool): boolean =>
  ASK_EXCHANGE_TOOLS.has(bridgeToolOf(tool));

/** A `show_block` call (D41). */
export const isShowBlockTool = (tool: NamedTool): boolean =>
  bridgeToolOf(tool) === SHOW_BLOCK_TOOL_NAME;

/**
 * Display name for a tool. In-process MCP tools stream as
 * `mcp__<server>__<tool>`; show just the bare tool name in the timeline, as
 * for a bridge tool under its backend's own prefix.
 */
export function getToolLabel(tool: string | NamedTool): string {
  if (typeof tool !== "string" && tool.bridgeTool) return tool.bridgeTool;
  const name = typeof tool === "string" ? tool : tool.name;
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    return parts[parts.length - 1] || name;
  }
  return name;
}

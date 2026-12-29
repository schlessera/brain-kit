/**
 * Names of brain-ui's own in-process tools, as they appear in the tool-call
 * stream. The names themselves come from the SDK's tool contracts — this
 * module only derives the per-backend spellings the client has to match, so
 * the timeline, history reconstruction and per-tool rendering all agree.
 */

import {
  ASK_USER_LIST_TOOL_NAME as RAW_ASK_USER_LIST_TOOL_NAME,
  ASK_USER_TOOL_NAME as RAW_ASK_USER_TOOL_NAME,
  GET_CURRENT_LOCATION_TOOL_NAME as RAW_GET_CURRENT_LOCATION_TOOL_NAME,
  SHOW_BLOCK_TOOL_NAME as RAW_SHOW_BLOCK_TOOL_NAME,
  visibleToolName,
} from "@schlessera/brain-ui-sdk/client";

const ASK_USER_TOOL_NAME = visibleToolName(RAW_ASK_USER_TOOL_NAME, "claude");
export const GET_LOCATION_TOOL_NAME = visibleToolName(RAW_GET_CURRENT_LOCATION_TOOL_NAME, "claude");

const LEGACY_MCP_PREFIX = "mcp__brain_ui__";
const MCP_PREFIX = "mcp__brain-ui__";

/**
 * Pre-rename transcripts used the `mcp__brain_ui__` server prefix; the server is
 * now `mcp__brain-ui__`. Normalize the legacy prefix so old tool calls resolve
 * to the same identifiers (special-card renderers, icons) as new ones instead of
 * falling back to a raw JSON blob.
 */
export function normalizeToolName(name: string): string {
  return name.startsWith(LEGACY_MCP_PREFIX)
    ? MCP_PREFIX + name.slice(LEGACY_MCP_PREFIX.length)
    : name;
}

// The pi backend registers its ask-user tool under the bare name.
const PI_ASK_USER_TOOL_NAME = visibleToolName(RAW_ASK_USER_TOOL_NAME, "pi");

export const isAskUserTool = (name: string | undefined): boolean =>
  !!name && (normalizeToolName(name) === ASK_USER_TOOL_NAME || name === PI_ASK_USER_TOOL_NAME);

const ASK_USER_LIST_TOOL_NAME = visibleToolName(RAW_ASK_USER_LIST_TOOL_NAME, "claude");
const PI_ASK_USER_LIST_TOOL_NAME = visibleToolName(RAW_ASK_USER_LIST_TOOL_NAME, "pi");

/** An `ask_user_list` call (#583), under either backend's spelling. */
export const isAskUserListTool = (name: string | undefined): boolean =>
  !!name &&
  (normalizeToolName(name) === ASK_USER_LIST_TOOL_NAME || name === PI_ASK_USER_LIST_TOOL_NAME);

/**
 * A call that opens an ask exchange — `ask_user` or `ask_user_list`. Both
 * consume `ChatMessage.askUserExchanges` in call order, so the transcript
 * must count them together or a list card would take a question's slot.
 */
export const isAskExchangeTool = (name: string | undefined): boolean =>
  isAskUserTool(name) ||
  isAskUserListTool(name) ||
  isAskUserRankTool(name) ||
  isAskUserFormTool(name);

const SHOW_BLOCK_TOOL_NAME = visibleToolName(RAW_SHOW_BLOCK_TOOL_NAME, "claude");
const PI_SHOW_BLOCK_TOOL_NAME = visibleToolName(RAW_SHOW_BLOCK_TOOL_NAME, "pi");

/** A `show_block` call, under either backend's spelling (D41). */
export const isShowBlockTool = (name: string | undefined): boolean =>
  !!name && (normalizeToolName(name) === SHOW_BLOCK_TOOL_NAME || name === PI_SHOW_BLOCK_TOOL_NAME);

/** A `session_export` call that answered with a file (#2778). A cheap look; the card parses the payload. */
export const isReadySessionExport = (tool: { name: string; output?: string }): boolean =>
  (normalizeToolName(tool.name) === "mcp__brain-ui__session_export" ||
    tool.name === "session_export") &&
  /^\s*\{\s*"status"\s*:\s*"ready"/.test(tool.output ?? "");

// `isLocationTool` used to live here and was never called: the location result
// is rendered by the contract-bound renderer now, which matches every spelling
// of the name rather than the MCP-prefixed one alone.

/** A ranking exchange, under either backend spelling. */
export const isAskUserRankTool = (name: string | undefined): boolean =>
  name === "ask_user_rank" || name === "mcp__brain-ui__ask_user_rank";

export const isAskUserFormTool = (name: string | undefined): boolean =>
  name === "ask_user_form" || name === "mcp__brain-ui__ask_user_form";

/**
 * Display name for a tool. In-process MCP tools stream as
 * `mcp__<server>__<tool>`; show just the bare tool name in the timeline.
 */
export function getToolLabel(name: string): string {
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    return parts[parts.length - 1] || name;
  }
  return name;
}

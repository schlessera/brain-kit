import { bridgeToolOf, LEGACY_MCP_PREFIX, type NamedTool } from "../../../lib/tool-names.js";

const CLAUDE_MCP_PREFIX = "mcp__brain-ui__";

/**
 * Exact set of tool names bound by `registerHeavyRenderers` (`renderers/heavy.ts`).
 *
 * Kept strictly in sync with:
 * - `brainUiToolPack` (`bind`: bare, `mcp__brain-ui__`, `mcp__brain_ui__`), `request_secret` included
 * - `githubToolPack` (`bind`: bare, `mcp__brain-ui__`, `mcp__brain_ui__`)
 * - `calendarToolPack` (`boundToolNames`: bare, `mcp__brain-ui__`, `mcp__brain_ui__`)
 * - `gmailToolPack` (`everySpelling`: bare and `mcp__brain-ui__` ONLY — legacy `mcp__brain_ui__` is intentionally excluded)
 * - `apifyToolPack` (exact approval names + `apifyToolName` over the 10 `APIFY_TOOL_NAMES`)
 */
const EXACT_HEAVY_NAMES: ReadonlySet<string> = (() => {
  const names = new Set<string>([
    "Apify catalog search",
    "Apify Actor inspection",
    "Apify Actor run",
  ]);
  const threeSpellings = [
    "show_block",
    "get_current_location",
    "request_image_mask",
    "request_image_markup",
    "request_secret",
    "brain_github_issue_read",
    "brain_github_issue_search",
    "brain_github_issue_create",
    "brain_github_issue_comment",
    "brain_google_calendar_read",
  ];
  for (const name of threeSpellings) {
    names.add(name);
    names.add(`${CLAUDE_MCP_PREFIX}${name}`);
    names.add(`${LEGACY_MCP_PREFIX}${name}`);
  }
  const twoSpellings = ["brain_google_gmail_search", "brain_google_gmail_read"];
  for (const name of twoSpellings) {
    names.add(name);
    names.add(`${CLAUDE_MCP_PREFIX}${name}`);
  }
  return names;
})();

const APIFY_OPERATION_NAMES = new Set<string>([
  "brain_apify_availability",
  "brain_apify_approvals",
  "brain_apify_revoke",
  "brain_apify_discover",
  "brain_apify_inspect",
  "brain_apify_prepare",
  "brain_apify_run",
  "brain_apify_status",
  "brain_apify_results",
  "brain_apify_abort",
]);

/**
 * True if and only if `tool` is matched by one of the heavy built-in renderer
 * packs registered by `renderers/heavy.ts`. Kept free of renderer imports so
 * collapsed timelines never pull in `tool-views` or renderer packs.
 */
export function needsHeavyRenderer(tool: NamedTool): boolean {
  // The name the registry resolves under (`ToolCallView.bridgeTool`).
  if (tool.bridgeTool !== null && EXACT_HEAVY_NAMES.has(tool.bridgeTool ?? tool.name)) return true;
  const bridgeTool = bridgeToolOf(tool);
  return bridgeTool !== null && APIFY_OPERATION_NAMES.has(bridgeTool);
}

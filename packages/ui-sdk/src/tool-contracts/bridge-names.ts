/**
 * Canonical names of the chat-UI bridge tools, kept separate from the full Zod
 * input/payload schemas so browser modules that only match tool names do not
 * pull in every bridge contract schema.
 */
export const ASK_USER_TOOL_NAME = "ask_user";
export const ASK_USER_LIST_TOOL_NAME = "ask_user_list";
export const ASK_USER_RANK_TOOL_NAME = "ask_user_rank";
export const ASK_USER_FORM_TOOL_NAME = "ask_user_form";
export const GET_CURRENT_LOCATION_TOOL_NAME = "get_current_location";
export const REQUEST_IMAGE_MASK_TOOL_NAME = "request_image_mask";
export const REQUEST_IMAGE_MARKUP_TOOL_NAME = "request_image_markup";
export const QUERY_ACTIVITY_TOOL_NAME = "query_activity";
export const TURN_TEMP_TOOL_NAME = "turn_temp";
export const SHOW_BLOCK_TOOL_NAME = "show_block";

/**
 * Every tool name a host answers through the bridge, canonical (unprefixed).
 * Literal for the reason above; `packages/ui-sdk/tests/bridge-naming.test.ts`
 * holds it equal to the names the contracts declare.
 *
 * @experimental May change before 1.0.
 */
export const HOST_BRIDGE_TOOL_NAMES: readonly string[] = /* @__PURE__ */ Object.freeze([
  ASK_USER_TOOL_NAME,
  ASK_USER_LIST_TOOL_NAME,
  ASK_USER_RANK_TOOL_NAME,
  ASK_USER_FORM_TOOL_NAME,
  GET_CURRENT_LOCATION_TOOL_NAME,
  REQUEST_IMAGE_MASK_TOOL_NAME,
  REQUEST_IMAGE_MARKUP_TOOL_NAME,
  QUERY_ACTIVITY_TOOL_NAME,
  TURN_TEMP_TOOL_NAME,
  SHOW_BLOCK_TOOL_NAME,
  "propose_policy_change",
  "inbox_list",
  "inbox_get",
  "inbox_add",
  "resolve_action",
  "complete_share",
  "reference_source",
  "reference_worktree",
  "reference_read",
  "brain_compute_health",
  "brain_compute_plan",
  "brain_compute_run",
  "brain_compute_status",
  "brain_compute_cancel",
  "brain_compute_collect",
  "request_secret",
  "schedule_task",
  "list_scheduled_tasks",
  "cancel_scheduled_task",
  "read_attachment",
  "web_search",
  "fetch_content",
  "get_search_content",
  "source_check",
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
  "brain_github_issue_read",
  "brain_github_issue_search",
  "brain_github_issue_create",
  "brain_github_issue_comment",
  "brain_google_gmail_search",
  "brain_google_gmail_read",
  "brain_google_gmail_modify",
  "brain_google_gmail_trash",
  "brain_google_gmail_draft",
  "brain_google_gmail_send",
  "brain_google_calendar_read",
  "brain_google_calendar_event",
  "brain_google_calendar_respond",
  "brain_read_base",
  "brain_add",
  "brain_update",
  "brain_archive",
  "write_file",
  "edit_file",
  "apply_staged_changes",
]);

let known: ReadonlySet<string> | undefined;

/**
 * The canonical bridge tool a visible name stands for on a backend declaring
 * `prefix`, or null when it is not one. The match is exact: the whole prefix,
 * then a whole canonical name. `null` as a prefix declares no bridge tools.
 *
 * @experimental May change before 1.0.
 */
export function bridgeToolNameFor(visibleName: string, prefix: string | null): string | null {
  if (prefix === null || !visibleName.startsWith(prefix)) return null;
  const name = visibleName.slice(prefix.length);
  return (known ??= new Set(HOST_BRIDGE_TOOL_NAMES)).has(name) ? name : null;
}

/** Provider tool names allow only these characters, and this many. */
const PREFIX = /^[A-Za-z0-9_-]{0,64}$/;

/**
 * Why a declared bridge-tool prefix cannot be used, or null when it can. A
 * prefix must be a string of tool-name characters, or null for a backend that
 * exposes no bridge tools, and no prefixed name may read as another bridge
 * tool's canonical name.
 *
 * @experimental May change before 1.0.
 */
export function bridgeToolPrefixProblem(prefix: unknown): string | null {
  if (prefix === null) return null;
  if (prefix === undefined)
    return 'is missing: declare the prefix its bridge tools carry, "" for bare names, or null for no bridge tools';
  if (typeof prefix !== "string") return `must be a string or null, not ${typeof prefix}`;
  if (!PREFIX.test(prefix)) return "must be at most 64 letters, digits, underscores or hyphens";
  if (prefix === "") return null;
  const names = new Set(HOST_BRIDGE_TOOL_NAMES);
  const clash = HOST_BRIDGE_TOOL_NAMES.find((name) => names.has(prefix + name));
  return clash ? `makes "${clash}" read as the different bridge tool "${prefix + clash}"` : null;
}

import {
  APIFY_TOOL_NAMES,
  GITHUB_TOOL_NAMES,
  GITHUB_TOOL_NAME_LIST,
  GOOGLE_TOOL_NAMES,
  DEPLOYMENT_CAPABILITIES,
  type DeploymentCapability,
  type StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";

/**
 * Claude's native file writers (#6064): every list of them reads this one, so
 * none can miss a name `MUTATING_TOOLS` (`./tool-policy.ts`) locks as a native
 * write. The pinned runtime offers no `MultiEdit`; a runtime that offers it
 * again meets every refusal and observation the others do.
 */
export const NATIVE_WRITE_TOOLS: readonly string[] = Object.freeze([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

const handlers: Record<string, string> = {
  ask_user: "askUser",
  ask_user_list: "askUserList",
  ask_user_rank: "askUserRank",
  ask_user_form: "askUserForm",
  get_current_location: "getLocation",
  request_image_mask: "requestMask",
  request_image_markup: "requestImageMarkup",
  query_activity: "queryActivity",
  propose_policy_change: "proposePolicyChange",
  inbox_list: "inboxList",
  inbox_get: "inboxGet",
  inbox_add: "inboxAdd",
  resolve_action: "resolveAction",
  complete_share: "completeShare",
  brain_read_base: "readBrainBase",
  reference_source: "referenceAccess",
  reference_worktree: "referenceAccess",
  reference_read: "referenceAccess",
  brain_compute_health: "compute",
  brain_compute_plan: "compute",
  brain_compute_run: "compute",
  brain_compute_status: "compute",
  brain_compute_cancel: "compute",
  brain_compute_collect: "compute",
  ...Object.fromEntries(Object.values(APIFY_TOOL_NAMES).map((name) => [name, "apify"])),
  read_attachment: "readAttachment",
  request_secret: "requestSecret",
  session_export: "exportSession",
  session_export_fetch: "fetchSessionExport",
  ...Object.fromEntries(GITHUB_TOOL_NAME_LIST.map((name) => [name, "github"])),
  // Gmail (#4207): the host decides posture per call (ruling 6), so no membership here beyond its handler.
  ...Object.fromEntries(GOOGLE_TOOL_NAMES.map((name) => [name, "google"])),
  brain_add: "applyBrain",
  brain_update: "applyBrain",
  brain_archive: "applyBrain",
  write_file: "applyBrain",
  edit_file: "applyBrain",
  apply_staged_changes: "applyBrain",
};
const visual = new Set([
  "request_image_mask",
  "request_image_markup",
  // The secret capture card needs someone to read it and type (#5703).
  "request_secret",
  "ask_user_list",
  "ask_user_rank",
  "ask_user_form",
]);
// Apify (#3162) and GitHub writes (#3798) stay inside interactive typed turns: voice and no-grant turns keep their memberships.
const interactive = new Set([
  "propose_policy_change",
  "inbox_add",
  "resolve_action",
  "complete_share",
  ...Object.values(APIFY_TOOL_NAMES),
  GITHUB_TOOL_NAMES.create,
  GITHUB_TOOL_NAMES.comment,
  // An export of the conversation (#2778) is asked for and picked up by someone reading it.
  "session_export",
  "session_export_fetch",
]);

/**
 * The per-deployment capability a bridge tool belongs to (#6503), or undefined.
 * Each capability's bridge handler has the capability's own name.
 */
function deploymentCapabilityOf(toolName: string): DeploymentCapability | undefined {
  // The same name forms `toolAvailabilityRefusal` reads: visible or bare.
  const handler = handlers[toolName.replace(/^mcp__brain-ui__/, "")];
  return DEPLOYMENT_CAPABILITIES.find((capability) => capability === handler);
}

/** Whether a tool belongs to a per-deployment capability the session did not retain (#6503). */
export function outsideSessionCapabilities(
  toolName: string,
  capabilities: readonly DeploymentCapability[] | undefined,
): boolean {
  if (!capabilities) return false;
  const capability = deploymentCapabilityOf(toolName);
  return capability !== undefined && !capabilities.includes(capability);
}

/**
 * Registration is stable within a session; these live facts are authority
 * only at call time. `capabilities` is the session's retained per-deployment
 * set (#6503): a tool of any other capability is not in its roster, so no
 * path may run it.
 */
export function toolAvailabilityRefusal(
  req: StartTurnRequest,
  toolName: string,
  capabilities?: readonly DeploymentCapability[],
): string | undefined {
  if (req.autonomous) return undefined;
  if (outsideSessionCapabilities(toolName, capabilities))
    return `Tool "${toolName}" is not in this session's roster: this deployment had not configured it when the session started.`;
  const name = toolName.replace(/^mcp__brain-ui__/, "");
  if (
    NATIVE_WRITE_TOOLS.includes(name) &&
    (req.posture === "voice" || req.workerSandbox?.profile !== "governed")
  )
    return "Native writes require a governed typed turn.";
  if (
    (visual.has(name) || interactive.has(name)) &&
    (req.noGrantSurface || req.posture === "voice")
  )
    return `Tool "${name}" requires an interactive typed grant surface.`;
  const handler = handlers[name];
  if (handler && typeof (req.bridge as unknown as Record<string, unknown>)[handler] !== "function")
    return `Tool "${name}" has no available host handler in this turn.`;
}

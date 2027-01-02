/**
 * Whether a bridge tool can run in the current turn at all (#2490). A
 * session's tools are registered once, so a voice turn, or one with nothing
 * that can answer a card, still lists tools it must not run. A backend asks
 * here for each call, before any remembered grant or approval card
 * (docs/decisions/voice-permission.md).
 *
 * @experimental Backend toolkit; may change before 1.0.
 */
import { APIFY_TOOL_NAMES } from "../tool-contracts/apify.js";
import { GITHUB_TOOL_NAMES, GITHUB_TOOL_NAME_LIST } from "../tool-contracts/github-names.js";
import { GOOGLE_TOOL_NAMES } from "../tool-contracts/google.js";
import { SCHEDULE_TOOL_NAMES } from "../tool-contracts/schedule.js";
import type { AutonomousTurnOptions, BackendBridge } from "./backend.js";
import { DEPLOYMENT_CAPABILITIES, type DeploymentCapability } from "./deployment-capabilities.js";

/** Shared bridge tools whose card someone has to look at. */
export const VISUAL_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  "request_image_mask",
  "request_image_markup",
  // The secret capture card needs someone to read it and type (#5703).
  "request_secret",
  "ask_user_list",
  "ask_user_rank",
  "ask_user_form",
]);

/** Shared bridge tools that change something the owner decides in a typed turn. */
export const INTERACTIVE_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  "propose_policy_change",
  "inbox_add",
  "resolve_action",
  "complete_share",
  // Apify (#3162) and GitHub writes (#3798).
  ...Object.values(APIFY_TOOL_NAMES),
  GITHUB_TOOL_NAMES.create,
  GITHUB_TOOL_NAMES.comment,
  // Schedule creation and cancellation (#916) each wait for a host card.
  SCHEDULE_TOOL_NAMES.create,
  SCHEDULE_TOOL_NAMES.cancel,
]);

/** The bridge method each shared bridge tool runs through. */
export const BRIDGE_TOOL_HANDLERS: Readonly<Record<string, keyof BackendBridge>> = Object.freeze({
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
  read_attachment: "readAttachment",
  request_secret: "requestSecret",
  ...Object.fromEntries(Object.values(APIFY_TOOL_NAMES).map((name) => [name, "apify"])),
  ...Object.fromEntries(GITHUB_TOOL_NAME_LIST.map((name) => [name, "github"])),
  // Gmail (#4207): the host decides posture per call (ruling 6), so it is in neither set above.
  ...Object.fromEntries(GOOGLE_TOOL_NAMES.map((name) => [name, "google"])),
  ...Object.fromEntries(Object.values(SCHEDULE_TOOL_NAMES).map((name) => [name, "schedules"])),
});

/** What the check reads of the current turn. */
export interface BridgeToolTurn {
  readonly autonomous?: AutonomousTurnOptions;
  readonly noGrantSurface?: boolean;
  readonly posture?: "voice";
  readonly bridge: BackendBridge | null;
  /** The deployment capabilities the session kept (#6503); absent, none is refused on this ground. */
  readonly capabilities?: readonly DeploymentCapability[];
}

export interface BridgeToolAvailabilityOptions {
  /** The name the model called, for the roster refusal; `sharedToolName` when absent. */
  calledAs?: string;
  /** Tools only this backend routes through the bridge, with the method each needs. */
  handlers?: Readonly<Record<string, keyof BackendBridge>>;
}

/** Whether a shared bridge tool belongs to a deployment capability the session did not keep (#6503). */
export function bridgeToolOutsideCapabilities(
  sharedToolName: string,
  capabilities: readonly DeploymentCapability[] | undefined,
): boolean {
  const handler = Object.hasOwn(BRIDGE_TOOL_HANDLERS, sharedToolName)
    ? BRIDGE_TOOL_HANDLERS[sharedToolName]
    : undefined;
  // Each capability's bridge method has the capability's own name.
  const capability = DEPLOYMENT_CAPABILITIES.find((candidate) => candidate === handler);
  return Boolean(capability && capabilities && !capabilities.includes(capability));
}

/**
 * Why the current turn cannot run a bridge tool, worded for the model, or
 * undefined when it can or the tool is not a bridge tool. `sharedToolName` is
 * the name without the backend's own prefix. An autonomous turn has its own
 * envelope and is not decided here.
 */
export function bridgeToolAvailabilityRefusal(
  turn: BridgeToolTurn,
  sharedToolName: string,
  options: BridgeToolAvailabilityOptions = {},
): string | undefined {
  if (turn.autonomous) return undefined;
  if (bridgeToolOutsideCapabilities(sharedToolName, turn.capabilities))
    return `Tool "${options.calledAs ?? sharedToolName}" is not in this session's roster: this deployment had not configured it when the session started.`;
  if (
    (VISUAL_BRIDGE_TOOLS.has(sharedToolName) || INTERACTIVE_BRIDGE_TOOLS.has(sharedToolName)) &&
    (turn.noGrantSurface || turn.posture === "voice")
  )
    return `Tool "${sharedToolName}" requires an interactive typed grant surface.`;
  const table = [BRIDGE_TOOL_HANDLERS, options.handlers].find(
    (handlers) => handlers && Object.hasOwn(handlers, sharedToolName),
  );
  const handler = table?.[sharedToolName];
  if (handler && typeof turn.bridge?.[handler] !== "function")
    return `Tool "${sharedToolName}" has no available host handler in this turn.`;
}

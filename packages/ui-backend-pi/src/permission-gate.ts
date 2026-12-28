/**
 * Host decisions for the worker permission RPC.
 *
 * It implements the same approval posture as the Claude backend:
 *
 * - Tools on the allowlist run with no round-trip (DEFAULT_PI_ALLOWED_TOOLS
 *   mirrors Claude's DEFAULT_ALLOWED_TOOLS: all curated tools except
 *   `brain_archive`, plus the recommended web extension's tools).
 * - A `bash` command matching a confirm pattern raises an approval card even
 *   though bash itself is allowlisted (destructive shapes: recursive delete,
 *   history rewrites, `brain archive`).
 * - A `brain_update` that sets `status: "archived"` raises one too, for the
 *   same reason `brain_archive` is off the allowlist: it is the same
 *   visibility change, through a tool that is on it.
 * - Any tool NOT on the allowlist raises an approval card — the safe
 *   direction for third-party extension/MCP tools, and exactly how a
 *   non-allowlisted MCP tool behaves on the Claude backend.
 * - When the turn declared `enforceAllowedTools`, that card is marked
 *   `outsideEnforcedAllowlist` so the host decides it on its own merits
 *   instead of answering from a grant remembered under a wider posture.
 * - When the turn declared `noGrantSurface`, no card is raised at all: there
 *   is nothing that could answer one, so the shared gate refuses the request
 *   and the model is told why.
 *
 * The worker's outer Agent hook blocks denied calls and applies approved
 * edits after the host has checked the edited input.
 */

import {
  APIFY_TOOL_NAMES,
  DEPLOYMENT_CAPABILITIES,
  GITHUB_TOOL_NAMES,
  GITHUB_TOOL_NAME_LIST,
  GOOGLE_TOOL_NAMES,
  WEB_TOOL_NAME_LIST,
  checkEditedApproval,
  createToolPermissionRequest,
  decideToolPermission,
} from "@schlessera/brain-ui-sdk/server";

import {
  compileWorkerCommandPolicy,
  denyWorkerCommand,
  requestPolicyPermission,
} from "@schlessera/brain-host-runtime";
import {
  readAdmissionSafety,
  safetyAdmissionRefusal,
  toolAdmissionSafety,
} from "@schlessera/brain-ui-sdk/server";
import {
  commitOutwardPlan,
  observeOutwardPlan,
  OUTWARD_VOICE_REFUSAL,
} from "@schlessera/brain-host-runtime/internal";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import type { TurnContext } from "./turn-context.js";
import { PI_BRAIN_UPDATE_TOOL_NAME } from "./tools.js";
import { preparePiOutwardPlan, rememberPiAdmission } from "./tool-admission.js";

interface PermissionGateOptions {
  /** The session's turn holder — the gate reads the CURRENT turn's bridge. */
  turn: TurnContext;
  /** Tool names that run without an approval card. */
  allowedTools: ReadonlySet<string>;
  /** Compiled confirm patterns for bash commands (may be empty). */
  confirmPatterns: readonly RegExp[];
}

/** Tools that require an interactive typed grant surface (visual + interactive mutations). */
const INTERACTIVE_GRANT_SURFACE_TOOLS: ReadonlySet<string> = new Set([
  "ask_user_list",
  "ask_user_rank",
  "ask_user_form",
  "request_image_mask",
  "request_image_markup",
  // Apify (#3162) and GitHub writes (#3798) stay inside interactive typed turns: voice and no-grant turns keep their memberships.
  "propose_policy_change",
  "inbox_add",
  "resolve_action",
  "complete_share",
  ...Object.values(APIFY_TOOL_NAMES),
  GITHUB_TOOL_NAMES.create,
  GITHUB_TOOL_NAMES.comment,
  // The secret capture card (#5703) needs someone to read it and type.
  "request_secret",
]);

/** Bridge method required by each registered bridge tool. */
const PI_TOOL_BRIDGE_HANDLERS: Readonly<Record<string, string>> = {
  ask_user: "askUser",
  ask_user_list: "askUserList",
  ask_user_rank: "askUserRank",
  ask_user_form: "askUserForm",
  request_image_mask: "requestMask",
  request_image_markup: "requestImageMarkup",
  get_current_location: "getLocation",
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
  ...Object.fromEntries(WEB_TOOL_NAME_LIST.map((name) => [name, "webAccess"])),
  ...Object.fromEntries(GITHUB_TOOL_NAME_LIST.map((name) => [name, "github"])),
  // Gmail (#4207): the host decides posture per call (ruling 6), so no membership here beyond its handler.
  ...Object.fromEntries(GOOGLE_TOOL_NAMES.map((name) => [name, "google"])),
  request_secret: "requestSecret",
};

const EMPTY_COMPILED_COMMAND_POLICY = compileWorkerCommandPolicy(undefined);
const compiledCommandPolicies = new WeakMap<
  NonNullable<TurnContext["commandPolicy"]>,
  ReturnType<typeof compileWorkerCommandPolicy>
>();

function compiledCommandPolicy(turn: TurnContext) {
  if (turn.autonomous || !turn.commandPolicy) return EMPTY_COMPILED_COMMAND_POLICY;
  let compiled = compiledCommandPolicies.get(turn.commandPolicy);
  if (!compiled) {
    compiled = compileWorkerCommandPolicy(turn.commandPolicy);
    compiledCommandPolicies.set(turn.commandPolicy, compiled);
  }
  return compiled;
}

/** Registered bridge tools refuse before remembered grants or permission cards. */
export function piToolAvailabilityRefusal(turn: TurnContext, name: string): string | undefined {
  if (turn.autonomous) return undefined;
  const handler = Object.hasOwn(PI_TOOL_BRIDGE_HANDLERS, name)
    ? PI_TOOL_BRIDGE_HANDLERS[name]
    : undefined;
  // A capability the session did not retain is no member of its roster (#6511).
  // Each capability's bridge handler has the capability's own name.
  const capability = DEPLOYMENT_CAPABILITIES.find((candidate) => candidate === handler);
  if (capability && turn.capabilities && !turn.capabilities.includes(capability))
    return `Tool "${name}" is not in this session's roster: this deployment had not configured it when the session started.`;
  if (
    INTERACTIVE_GRANT_SURFACE_TOOLS.has(name) &&
    (turn.noGrantSurface || turn.posture === "voice")
  )
    return `Tool "${name}" requires an interactive typed grant surface.`;
  if (
    handler &&
    typeof (turn.bridge as unknown as Record<string, unknown> | null)?.[handler] !== "function"
  )
    return `Tool "${name}" has no available host handler in this turn.`;
}

export async function decidePiToolPermission(
  options: PermissionGateOptions,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId: string,
): Promise<PermissionDecision> {
  try {
    return await decidePiToolPermissionUnchecked(options, toolName, input, toolUseId);
  } catch (error) {
    return {
      behavior: "deny",
      message: error instanceof Error ? error.message : "Host tool admission is unavailable.",
    };
  }
}

async function decidePiToolPermissionUnchecked(
  options: PermissionGateOptions,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId: string,
): Promise<PermissionDecision> {
  const { turn, allowedTools } = options;
  const unavailable = piToolAvailabilityRefusal(turn, toolName);
  if (unavailable) return { behavior: "deny", message: unavailable };
  const policy = compiledCommandPolicy(turn);
  const safety = toolAdmissionSafety(turn.bridge, toolUseId, toolName);
  const outward = (value: unknown) =>
    preparePiOutwardPlan(turn, {
      toolName,
      input: value,
      allow: turn.commandPolicy?.outwardAllow,
      taint: turn.commandPolicy?.taint,
      safety,
      autonomous: Boolean(turn.autonomous),
      voice: turn.posture === "voice",
    });
  const observePlan = (
    plan: ReturnType<typeof outward>,
    value: unknown,
    decision: Parameters<typeof observeOutwardPlan>[1]["decision"],
  ) =>
    observeOutwardPlan(plan, {
      bridge: turn.bridge,
      toolName,
      input: value,
      toolUseId,
      decision,
    });
  const observe = (
    value: unknown,
    decision: Parameters<typeof observeOutwardPlan>[1]["decision"],
  ) => observePlan(outward(value), value, decision);
  const denied = denyWorkerCommand(policy, {
    bridge: turn.bridge,
    toolName,
    shellToolName: "bash",
    input,
    toolUseId,
  });
  if (denied) {
    observeOutwardPlan(
      preparePiOutwardPlan(turn, {
        toolName,
        input,
        taint: turn.commandPolicy?.taint,
        autonomous: Boolean(turn.autonomous),
      }),
      { bridge: turn.bridge, toolName, input, toolUseId, decision: "refused" },
    );
    return { behavior: "deny", message: denied };
  }
  if (turn.signal?.aborted)
    return { behavior: "deny", message: "Turn cancelled before tool admission." };
  let snapshot = readAdmissionSafety(safety);
  let waited = false;
  for (const pending of safety?.pendingRecording?.(snapshot, turn.signal ?? undefined) ?? []) {
    waited = true;
    await pending;
  }
  if (turn.signal?.aborted)
    return { behavior: "deny", message: "Turn cancelled before tool admission." };
  if (waited || (snapshot && !snapshot.recordingAvailable)) {
    const refusal = safetyAdmissionRefusal(safety, snapshot);
    if (refusal) return { behavior: "deny", message: refusal };
    snapshot = readAdmissionSafety(safety);
  }
  const outwardPlan = outward(input);

  let outwardApproved = false;
  const confirmPatterns = [
    ...options.confirmPatterns,
    ...policy.confirm,
    ...(outwardPlan.pattern ? [outwardPlan.pattern] : []),
  ];
  if (outwardPlan.voiceRefusal) {
    observePlan(outwardPlan, input, "refused");
    return { behavior: "deny", message: OUTWARD_VOICE_REFUSAL };
  }
  let effective = input;
  // Per-use confirmation precedes any rememberable tool grant, including bash
  // omitted from an operator's allowlist. Neither card can answer the other.
  const commandAllowed = allowedTools.has("bash")
    ? allowedTools
    : new Set([...allowedTools, "bash"]);
  const perUse = decideToolPermission({
    toolName,
    shellToolName: "bash",
    updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
    input,
    allowedTools: commandAllowed,
    confirmPatterns,
  });
  const approvals = [
    perUse?.kind === "command" ? perUse : null,
    !allowedTools.has(toolName)
      ? decideToolPermission({
          toolName,
          shellToolName: "bash",
          updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
          input,
          allowedTools,
          confirmPatterns,
        })
      : null,
  ];
  for (const approval of approvals) {
    if (!approval) continue;
    const original = effective;
    const request = createToolPermissionRequest({
      toolUseId,
      toolName,
      input: original,
      description: approval.reason,
      approval,
      outsideEnforcedAllowlist: turn.enforceAllowedTools && approval.kind === "tool",
    });
    const decision = await requestPolicyPermission(policy, {
      bridge: turn.bridge ? { ...turn.bridge, admissionSafety: safety } : turn.bridge,
      request,
      shellToolName: "bash",
      permission: { noGrantSurface: turn.noGrantSurface },
      signal: turn.signal,
    });
    if (decision.behavior === "deny") {
      observe(original, decision);
      return decision;
    }
    if (approval.kind === "command" && outwardPlan.needsApproval) outwardApproved = true;
    if (decision.updatedInput !== undefined) {
      const editedOutward = outward(decision.updatedInput);
      const refusal =
        denyWorkerCommand(policy, {
          bridge: turn.bridge,
          toolName,
          shellToolName: "bash",
          input: decision.updatedInput,
          toolUseId,
        }) ||
        checkEditedApproval({
          toolName,
          shellToolName: "bash",
          updateToolName: PI_BRAIN_UPDATE_TOOL_NAME,
          confirmPatterns: [
            ...confirmPatterns,
            ...(editedOutward.pattern ? [editedOutward.pattern] : []),
          ],
          originalInput: original,
          editedInput: decision.updatedInput,
        });
      if (refusal) {
        observePlan(editedOutward, decision.updatedInput, "refused");
        return { behavior: "deny", message: refusal };
      }
      effective = decision.updatedInput;
    }
  }
  // The Google note rule (#5126), on the input that will run: a write that
  // would put a copied mail into the brain waits for the owner's card, and
  // what never enters a note is refused. Routed brain writes meet it on the
  // server's application route instead.
  const note = await turn.bridge?.googleNoteRule?.({ toolUseId, toolName, input: effective });
  if (note) {
    observe(effective, "refused");
    return { behavior: "deny", message: note };
  }
  // pi's readers query the index directly, in the worker or in process: an
  // admitted one runs only once the host indexed every application committed
  // before it. A failed update refuses it rather than serve stale results.
  if (turn.bridge?.awaitIndex) {
    try {
      await turn.bridge.awaitIndex(toolName);
    } catch (error) {
      const refused = {
        behavior: "deny" as const,
        message:
          error instanceof Error
            ? error.message
            : "The search index could not be brought up to date.",
      };
      observe(effective, refused);
      return refused;
    }
  }
  try {
    await turn.bridge?.inputSafety?.begin(toolUseId, toolName, effective);
  } catch (error) {
    return {
      behavior: "deny",
      message: error instanceof Error ? error.message : "Safety collection unavailable",
    };
  }
  for (const pending of safety?.pendingRecording?.(snapshot, turn.signal ?? undefined) ?? [])
    await pending;
  const finalPlan = outward(effective);
  const stale = commitOutwardPlan(finalPlan, {
    bridge: turn.bridge,
    safety,
    before: snapshot,
    approved: outwardApproved,
    signal: turn.signal,
  });
  observeOutwardPlan(finalPlan, {
    bridge: turn.bridge,
    toolName,
    input: effective,
    toolUseId,
    decision: stale ? "refused" : { behavior: "allow" },
  });
  if (stale) return { behavior: "deny", message: stale };
  rememberPiAdmission(turn, toolName, toolUseId, effective, snapshot, outwardApproved, safety);
  return effective === input
    ? { behavior: "allow" }
    : { behavior: "allow", updatedInput: effective };
}

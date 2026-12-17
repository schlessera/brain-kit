/** Host-only per-use provenance retained across rewrite and lock waits. */
import {
  classifyOutwardCall,
  type VisibleOutwardAction,
  type WorkerOutwardRule,
  type WorkerSessionTaint,
} from "@schlessera/brain-ui-sdk/internal";
import {
  readAdmissionSafety,
  SAFETY_ADMISSION_REFUSALS,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
  type BackendBridge,
} from "@schlessera/brain-ui-sdk/server";
import {
  commitOutwardPlan,
  prepareOutwardPlan,
  type OutwardPlan,
} from "@schlessera/brain-host-runtime/internal";
import type { TurnContext } from "./turn-context.js";

type Admission = {
  input: string;
  safety?: AdmissionSafety;
  before?: AdmissionSafetySnapshot;
  approved: boolean;
};
type TurnAdmissionState = {
  bridge: BackendBridge | null;
  configurationRoot: string | undefined;
  maintenance: TurnContext["maintenance"];
  calls: Map<string, Admission>;
  /** Resolved git push targets for this turn's frozen configurationRoot, keyed by `[remote, gitOptions]`. */
  remotes: Map<string, string | null>;
};
const admissions = new WeakMap<TurnContext, TurnAdmissionState>();
const key = (tool: string, id: string) => JSON.stringify([tool, id]);
const remoteKey = (action: VisibleOutwardAction) =>
  JSON.stringify([action.remote, action.gitOptions ?? []]);
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function remoteMatches(pattern: string, target: string): boolean {
  return new RegExp(`^${pattern.split("*").map(escapeRegex).join(".*")}$`, "i").test(target);
}

function turnState(turn: TurnContext): TurnAdmissionState {
  let state = admissions.get(turn);
  if (!state || state.bridge !== turn.bridge) {
    state = {
      bridge: turn.bridge,
      configurationRoot: turn.configurationRoot,
      maintenance: turn.maintenance,
      calls: new Map(),
      remotes: new Map(),
    };
    admissions.set(turn, state);
  } else if (
    state.configurationRoot !== turn.configurationRoot ||
    state.maintenance !== turn.maintenance
  ) {
    state.configurationRoot = turn.configurationRoot;
    state.maintenance = turn.maintenance;
    state.remotes.clear();
  }
  return state;
}

/**
 * Prepare an outward action plan for `turn`, reusing resolved git remote push
 * URLs within the same turn's frozen `configurationRoot` while always reading
 * live taint and admission safety synchronously on every fence (#6081).
 */
export function preparePiOutwardPlan(
  turn: TurnContext,
  options: {
    toolName: string;
    input: unknown;
    allow?: readonly WorkerOutwardRule[];
    autonomous?: boolean;
    voice?: boolean;
    taint?: () => WorkerSessionTaint | null;
    safety?: AdmissionSafety;
  },
): OutwardPlan {
  if (options.autonomous) {
    return {
      classification: { kind: "unknown", actions: [] },
      rules: [],
      tainted: false,
      needsApproval: false,
      voiceRefusal: false,
    };
  }
  const classification = classifyOutwardCall(options.toolName, "bash", options.input);
  if (classification.actions.length === 0) {
    return {
      classification,
      rules: [],
      tainted: false,
      needsApproval: false,
      voiceRefusal: false,
    };
  }
  // Always evaluate live taint/safety synchronously before consulting any cached remote target.
  const tainted = options.safety
    ? readAdmissionSafety(options.safety)!.restricted
    : options.taint?.() != null;
  const needsLookup =
    !classification.opaque &&
    !tainted &&
    !options.voice &&
    Boolean(options.allow?.length) &&
    Boolean(turn.configurationRoot)
      ? classification.actions.filter(
          (action) =>
            action.action === "git_push" &&
            !action.target &&
            !action.historyRewrite &&
            Boolean(action.remote),
        )
      : [];
  if (needsLookup.length === 0) {
    return prepareOutwardPlan({
      toolName: options.toolName,
      shellToolName: "bash",
      input: options.input,
      allow: options.allow,
      taint: options.taint,
      safety: options.safety,
      autonomous: false,
      voice: options.voice,
      configurationRoot: turn.configurationRoot,
      maintenance: turn.maintenance,
    });
  }
  const { remotes } = turnState(turn);
  if (!needsLookup.every((action) => remotes.has(remoteKey(action)))) {
    const plan = prepareOutwardPlan({
      toolName: options.toolName,
      shellToolName: "bash",
      input: options.input,
      allow: options.allow,
      taint: options.taint,
      safety: options.safety,
      autonomous: false,
      voice: options.voice,
      configurationRoot: turn.configurationRoot,
      maintenance: turn.maintenance,
    });
    if (!plan.tainted && !plan.classification.opaque) {
      for (const [index, original] of classification.actions.entries()) {
        if (
          original.action === "git_push" &&
          !original.target &&
          !original.historyRewrite &&
          original.remote
        ) {
          remotes.set(remoteKey(original), plan.classification.actions[index]?.target ?? null);
        }
      }
    }
    return plan;
  }
  const rules = classification.actions.map((action) => {
    if (action.action === "git_push" && !action.target && !action.historyRewrite && action.remote) {
      action.target = remotes.get(remoteKey(action)) ?? null;
    }
    if (!action.target) return null;
    return (
      options.allow?.find((rule) => {
        try {
          return (
            new RegExp(rule.command, "i").test(action.command) &&
            rule.remotes.some((remote) => remoteMatches(remote, action.target!))
          );
        } catch {
          return false;
        }
      }) ?? null
    );
  });
  const needsApproval = classification.actions.some(
    (action, index) => action.historyRewrite || !rules[index],
  );
  const command =
    options.input && typeof options.input === "object"
      ? (options.input as { command?: unknown }).command
      : undefined;
  const reason = classification.actions
    .map(
      (action) =>
        `${action.action.replaceAll("_", " ")} to ${action.target ?? "an unresolved destination"}${action.historyRewrite ? " (remote history rewrite always needs approval)" : ""}`,
    )
    .join("; ");
  const pattern =
    needsApproval && typeof command === "string" && command.trim()
      ? Object.assign(new RegExp(`^${escapeRegex(command)}$`, "i"), {
          effect: `Outward action: ${reason}.`,
        })
      : undefined;
  return {
    classification,
    rules,
    tainted: false,
    needsApproval,
    voiceRefusal: false,
    ...(pattern ? { pattern } : {}),
  };
}

export function rememberPiAdmission(
  turn: TurnContext,
  tool: string,
  id: string,
  input: unknown,
  before: AdmissionSafetySnapshot | undefined,
  approved: boolean,
  safety: AdmissionSafety | undefined,
): void {
  const state = turnState(turn);
  const identity = key(tool, id);
  if (!state.calls.has(identity) && state.calls.size >= 2000)
    throw new Error("Pi tool admission capacity exceeded");
  state.calls.set(identity, { input: JSON.stringify(input), before, approved, safety });
}

/** The dispatching continuation revalidates the original grant after settlement. */
export function pendingPiAdmission(
  turn: TurnContext,
  tool: string,
  id: string,
): Iterable<Promise<void>> {
  const state = admissions.get(turn);
  const admitted = state?.bridge === turn.bridge ? state.calls.get(key(tool, id)) : undefined;
  return (
    (admitted?.safety ?? turn.bridge?.admissionSafety)?.pendingRecording?.(
      admitted?.before,
      turn.signal ?? undefined,
    ) ?? []
  );
}

/** No approval or replay: re-evaluate only the authority this exact call already obtained. */
export function revalidatePiAdmission(
  turn: TurnContext,
  tool: string,
  id: string,
  input: unknown,
  consume = false,
): string | null {
  if (turn.signal?.aborted) return "Turn cancelled before tool admission.";
  const state = admissions.get(turn),
    admitted = state?.calls.get(key(tool, id));
  if (state?.bridge !== turn.bridge || !admitted || admitted.input !== JSON.stringify(input))
    // This call's own admission record is gone or no longer matches (#5711).
    return turn.bridge?.admissionSafety ? SAFETY_ADMISSION_REFUSALS.call_invalid : null;
  const plan = preparePiOutwardPlan(turn, {
    toolName: tool,
    input,
    allow: turn.commandPolicy?.outwardAllow,
    taint: turn.commandPolicy?.taint,
    safety: admitted.safety,
    autonomous: !!turn.autonomous,
    voice: turn.posture === "voice",
  });
  const refused = commitOutwardPlan(plan, {
    bridge: turn.bridge,
    safety: admitted.safety,
    before: admitted.before,
    approved: admitted.approved,
    signal: turn.signal,
  });
  if (!refused && consume) state!.calls.delete(key(tool, id));
  return refused;
}

/** Revoke a consumed or refused ticket; this never grants authority. */
export function forgetPiAdmission(turn: TurnContext, tool: string, id: string): void {
  admissions.get(turn)?.calls.delete(key(tool, id));
}

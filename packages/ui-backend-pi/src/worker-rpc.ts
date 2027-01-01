/**
 * The host side of the pi worker's RPCs (#2517): one handler per protocol
 * method, keyed by `method`. Every call first proves the turn is live and the
 * request is not a replay; a method without a handler is refused. Handlers
 * hold no state of their own: the worker session supplies its grants, locks,
 * native file versions and receipts through `PiWorkerRpcContext`.
 */
import { randomUUID } from "node:crypto";
import { safeResolveInRepo } from "./brain-access.js";
import {
  admitToolDispatch,
  BRAIN_APPLICATION_TOOLS,
  brainApplicationInput,
  brainReadBaseInput,
  bashLockKey,
  BRAIN_LOCK_KEY,
  isCompletedAutonomousToolCall,
  type BackendBridge,
  type compileConfirmPatterns,
  type KeyedLock,
} from "@schlessera/brain-ui-sdk/server";
import type {
  LaunchedWorker,
  NativeFileVersions,
  WorkerSandbox,
} from "@schlessera/brain-host-runtime";

import type { SessionCaps } from "./backend-options.js";
import {
  createRequestImageMaskTool,
  type createPiBridgeTools,
  REQUEST_IMAGE_MASK_INPUT_SCHEMA,
} from "./bridge-tools.js";
import { decidePiToolPermission } from "./permission-gate.js";
import { pendingPiAdmission, revalidatePiAdmission, forgetPiAdmission } from "./tool-admission.js";
import { workspaceWriteRefusal } from "@schlessera/brain-host-runtime";
import {
  readAdmissionSafety,
  reportSafetyRefusal,
  safetyAdmissionRefusal,
} from "@schlessera/brain-ui-sdk/server";

import { syncPiAuth } from "./session-storage.js";
import { toolLockAdmission, type TurnContext } from "./turn-context.js";
import { piOutputStatus, type PiWorkerMessage } from "./worker-protocol.js";
import type { PiWorkerReceipts } from "./worker-receipts.js";
import type { CallExecution } from "./worker-session.js";

export type PiWorkerRpc = Extract<PiWorkerMessage, { type: "rpc" }>;
type PiWorkerRpcMethod = PiWorkerRpc["method"];

/** Server permission grant for one exact tool call input. */
type PiWorkerGrant = { name: string; input: string };

/** Lazily cached parsed input per grant object (keeps grant shape `{ name, input }` intact, #6301). */
const APPLICATION_TOOLS: ReadonlySet<string> = new Set(Object.values(BRAIN_APPLICATION_TOOLS));
const grantParsedCache = new WeakMap<PiWorkerGrant, Record<string, unknown>>();

function grantInput(grant: PiWorkerGrant): Record<string, unknown> {
  let parsed = grantParsedCache.get(grant);
  if (!parsed) {
    parsed = JSON.parse(grant.input) as Record<string, unknown>;
    grantParsedCache.set(grant, parsed);
  }
  return parsed;
}

/** What one worker session lends its RPC handlers. */
export interface PiWorkerRpcContext {
  brainPath: string;
  turn: TurnContext;
  /** Throws unless the turn is active, unrevoked and has a bridge and a live signal. */
  live(): void;
  /** Server permission decisions by tool call id, each for one exact input. */
  grants: Map<string, PiWorkerGrant>;
  /** Held worker locks by lock id. */
  releases: Map<string, () => void>;
  workerLock: KeyedLock | undefined;
  /** The host's record of what each call's RPCs did. */
  executed(msg: PiWorkerRpc): CallExecution;
  /** Admits a permission request: a tool outside the provable set ends execution proof. */
  admitTool(toolName: string): void;
  autonomous: boolean;
  canFinalizeSafety?(toolName: string, toolId: string): boolean;
  /** The worker's resolved sandbox; native file observations require a governed one. */
  sandbox: Pick<WorkerSandbox, "profile"> & Partial<WorkerSandbox>;
  /** The host-supplied sandbox, if any; a governed one keeps the native write and edit tools. */
  workerSandbox: WorkerSandbox | undefined;
  observeFile(path: string): ReturnType<NonNullable<LaunchedWorker["observeFile"]>>;
  nativeVersions: NativeFileVersions;
  /** The worker reaches inference through the host relay, which owns its credential state. */
  relayed: boolean;
  agentDir: string;
  agentFiles: Record<string, string>;
  /** The one provider whose login the worker holds, in a trusted local turn (#3137). */
  nativeProvider?: string;
  allowedTools: ReadonlySet<string>;
  confirmPatterns: ReturnType<typeof compileConfirmPatterns>;
  bridgeTools: ReturnType<typeof createPiBridgeTools>;
  capabilities: SessionCaps;
  receipts: Pick<PiWorkerReceipts, "applications" | "persist">;
}

type PiWorkerRpcHandler = (
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  context: PiWorkerRpcContext,
) => Promise<unknown>;

/** The path a granted brain_read_base input names; undefined unless it is a valid input. */
function grantedReadBasePath(granted: string): string | undefined {
  try {
    const parsed = brainReadBaseInput.safeParse(JSON.parse(granted));
    return parsed.success ? parsed.data.path : undefined;
  } catch {
    return undefined;
  }
}

/** Releases one lock this session's worker holds. */
async function unlock(
  msg: PiWorkerRpc,
  _bridge: BackendBridge,
  { releases }: PiWorkerRpcContext,
): Promise<unknown> {
  if (
    typeof msg.input.lockId !== "string" ||
    Object.keys(msg.input).length !== 1 ||
    !releases.has(msg.input.lockId)
  )
    throw new Error("Unknown pi worker lock");
  releases.get(msg.input.lockId)!();
  releases.delete(msg.input.lockId);
  return { ok: true };
}

/** Takes the shared lock key a granted operation's exact input names. */
async function lock(
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  context: PiWorkerRpcContext,
): Promise<unknown> {
  const { grants, workerLock, brainPath, turn: turnContext, live, releases, executed } = context;
  const grant = grants.get(msg.toolCallId);
  if (!workerLock || !grant || grant.name !== msg.toolName)
    throw new Error("Pi worker lock has no server permission grant");
  const input = grantInput(grant);
  const fileTool = ["write_file", "edit_file"].includes(msg.toolName);
  // The worker locks the canonical contained target, including an internal
  // symlink or a missing leaf below an existing parent. Validate identically.
  const target =
    fileTool && typeof input.path === "string" ? safeResolveInRepo(brainPath, input.path) : null;
  const key =
    msg.toolName === "bash"
      ? bashLockKey(input.command as string)
      : fileTool
        ? target && `path:${target}`
        : BRAIN_LOCK_KEY;
  if (typeof key !== "string" || msg.input.key !== key || Object.keys(msg.input).length !== 1)
    throw new Error("Pi worker lock does not match the authorized operation");
  let release: (() => void) | undefined,
    transferred = false;
  try {
    release = await workerLock.acquire(key, toolLockAdmission(turnContext));
    for (const pending of pendingPiAdmission(turnContext, msg.toolName, msg.toolCallId))
      await pending;

    live();
    const stale = revalidatePiAdmission(turnContext, msg.toolName, msg.toolCallId, input);
    if (stale) throw new Error(stale);
    const lockId = randomUUID();
    releases.set(lockId, release);
    executed(msg).lock = true;
    transferred = true;
    return { lockId };
  } finally {
    if (!transferred) {
      release?.();
      grants.delete(msg.toolCallId);
      if (msg.toolName === "bash") {
        forgetPiAdmission(turnContext, msg.toolName, msg.toolCallId);
        await bridge.inputSafety?.refused?.(msg.toolCallId, true);
      }
    }
  }
}

/** Records one phase of a granted native file read or write against the worker's file view. */
async function fileObservation(
  msg: PiWorkerRpc,
  _bridge: BackendBridge,
  context: PiWorkerRpcContext,
): Promise<unknown> {
  const { grants, autonomous, sandbox, observeFile, nativeVersions, executed } = context;
  const grant = grants.get(msg.toolCallId);
  const input = grant && grantInput(grant);
  const phase = msg.input.phase;
  if (
    autonomous ||
    sandbox.profile !== "governed" ||
    !grant ||
    !input ||
    grant.name !== msg.toolName ||
    !["read_file", "write_file", "edit_file"].includes(msg.toolName) ||
    typeof input.path !== "string" ||
    msg.input.path !== input.path ||
    Object.keys(msg.input).length !== 2 ||
    !(
      msg.toolName === "read_file" ? ["read_start", "read_end"] : ["write_check", "write_end"]
    ).includes(phase as string)
  ) {
    throw new Error("Native file observation has no matching granted operation");
  }
  // After the file operation (`read_end`, `write_end`) it already happened, so a
  // safety failure says what it did stands; the cause texts say nothing ran (#5711).
  const afterEffect = phase === "read_end" || phase === "write_end";
  const settled = <T>(read: () => T): T => {
    try {
      return read();
    } catch (error) {
      if (afterEffect) throw new Error(SAFETY_UNSETTLED_AFTER_EFFECT);
      throw error;
    }
  };
  const safety = context.turn.bridge?.admissionSafety,
    before = settled(() => readAdmissionSafety(safety));
  const observed = observeFile(input.path);
  if (!observed) throw new Error("Native file observation is outside the worker file view");
  if (phase === "read_start")
    await nativeVersions.beginRead(msg.toolCallId, observed.key, observed.version);
  else if (phase === "read_end")
    await nativeVersions.finishRead(msg.toolCallId, observed.version, true);
  else if (phase === "write_check") {
    const refusal = nativeVersions.check(observed.key, observed.version);
    if (refusal) throw new Error(refusal);
    await nativeVersions.beginWrite(observed.key);
  } else await nativeVersions.finishWrite(observed.key, observed.version);
  executed(msg).phases.add(phase as string);
  try {
    for (const pending of safety?.pendingRecording?.(before, context.turn.signal ?? undefined) ??
      [])
      await pending;
  } catch (error) {
    if (afterEffect) throw new Error(SAFETY_UNSETTLED_AFTER_EFFECT);
    throw error;
  }
  const unavailable = safetyAdmissionRefusal(safety, before);
  if (unavailable) throw new Error(afterEffect ? SAFETY_UNSETTLED_AFTER_EFFECT : unavailable);
  return { ok: true };
}

/** A safety check that failed after a native file operation ran (#5711): what it did stands. */
export const SAFETY_UNSETTLED_AFTER_EFFECT =
  "Safety recording could not be confirmed after this call ran, so its result is withheld. Whatever it changed stands; read the file again before changing it.";

/** Writes the worker's refreshed native login back to the host's store. */
async function syncAuth(
  msg: PiWorkerRpc,
  _bridge: BackendBridge,
  { relayed, agentDir, agentFiles, nativeProvider }: PiWorkerRpcContext,
): Promise<unknown> {
  // A relayed worker's auth.json is a placeholder; the host refreshes its own store.
  if (relayed) throw new Error("A relayed pi worker cannot write the host's credential state");
  if (Object.keys(msg.input).length !== 1 || typeof msg.input.content !== "string")
    throw new Error("Malformed native pi state request");
  syncPiAuth(agentDir, agentFiles["auth.json"], msg.input.content, nativeProvider);
  agentFiles["auth.json"] = msg.input.content;
  return { ok: true };
}

/** Marks a permission RPC that the host explicitly denied before `live()` rejected it. */
class DeniedBeforeLiveError {
  constructor(readonly cause: unknown) {}
}

/** Decides one tool call: application tools defer to the server route, every other tool to the gate. */
async function permission(
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  context: PiWorkerRpcContext,
): Promise<unknown> {
  const {
    admitTool,
    turn: turnContext,
    workerSandbox,
    grants,
    allowedTools,
    confirmPatterns,
    live,
  } = context;
  admitTool(msg.toolName);
  // A question of this turn deferred its answer (#5691): nothing outside its
  // batch runs, and a batch of such refusals ends the worker's turn.
  const deferred = turnContext.askDeferral?.refusal(msg.toolCallId);
  if (deferred) return { behavior: "deny", message: deferred.reason, terminate: true };
  if (isCompletedAutonomousToolCall(turnContext.autonomous, msg.toolName, msg.input)) {
    return {
      behavior: "deny",
      message:
        "This call already completed before yielding; inspect its retained result instead of replaying it.",
    };
  }
  const application =
    APPLICATION_TOOLS.has(msg.toolName) &&
    !(workerSandbox?.profile === "governed" && ["write_file", "edit_file"].includes(msg.toolName));
  if (!turnContext.autonomous && application && !bridge.applyBrain)
    return { behavior: "deny", message: "No server application route is available in this turn." };
  if (application && bridge.applyBrain) {
    // Exact application authorization belongs to the server route.
    const safety = bridge.admissionSafety,
      before = readAdmissionSafety(safety);
    await bridge.inputSafety?.begin(msg.toolCallId, msg.toolName, msg.input);
    live();
    return permit(msg, bridge, context, { behavior: "allow" }, () =>
      safetyAdmissionRefusal(safety, before),
    );
  }
  grants.delete(msg.toolCallId);
  const decision = await decidePiToolPermission(
    { turn: turnContext, allowedTools, confirmPatterns },
    msg.toolName,
    msg.input,
    msg.toolCallId,
  );
  if (decision.behavior !== "allow") {
    try {
      live();
    } catch (error) {
      throw new DeniedBeforeLiveError(error);
    }
    return decision;
  }
  live();
  const input = decision.updatedInput ?? msg.input;
  return permit(
    msg,
    bridge,
    context,
    decision,
    () => revalidatePiAdmission(turnContext, msg.toolName, msg.toolCallId, input),
    { name: msg.toolName, input: JSON.stringify(input) },
  );
}

/** A permission ticket is not proof that Bash dispatched. Non-Bash routes
 * perform their serialized final check here. Bash instead records allowance
 * in its one-use final-admission RPC, after rewrite and lock waits. The grant
 * is published with no await after its relevant check. */
async function permit(
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  context: PiWorkerRpcContext,
  decision: unknown,
  refusal: () => string | null,
  grant?: PiWorkerGrant,
): Promise<unknown> {
  const validate = () => {
    context.turn.signal?.throwIfAborted();
    context.live();
    return refusal();
  };
  // A throw from the exposure comes after the commit: it rejects the request
  // rather than answering a deny.
  let exposing = false;
  try {
    await admitToolDispatch({
      inputSafety: bridge.inputSafety,
      toolUseId: msg.toolCallId,
      validate,
      pending: () => pendingPiAdmission(context.turn, msg.toolName, msg.toolCallId),
      // Bash cannot execute with this permission ticket: it must consume a
      // separate final-admission RPC after its rewrite and lock waits.
      dispatchesNow: msg.toolName !== "bash",
      expose: () => {
        exposing = true;
        context.live();
        if (grant) {
          context.grants.set(msg.toolCallId, grant);
          context.executed(msg).input = grantInput(grant);
        }
      },
    });
  } catch (error) {
    if (exposing) throw error;
    return {
      behavior: "deny",
      message: error instanceof Error ? error.message : "Safety recording refused this call.",
    };
  }

  return decision;
}

/** Runs one granted bridge tool on the host; a hosted mask records its application receipt. */
async function bridgeCall(
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  session: PiWorkerRpcContext,
): Promise<unknown> {
  const { grants, bridgeTools, executed, live, brainPath, turn: turnContext } = session;
  const { applications, persist } = session.receipts;
  const grant = grants.get(msg.toolCallId);
  grants.delete(msg.toolCallId);
  if (!grant || grant.name !== msg.toolName || grant.input !== JSON.stringify(msg.input)) {
    throw new Error("Pi worker bridge call has no matching server permission decision.");
  }
  const tool = bridgeTools.find((tool) => tool.name === msg.toolName);
  if (!tool) throw new Error("Pi worker bridge is outside the turn's capability roster.");
  executed(msg).host = true;
  if (msg.toolName === "request_image_mask") {
    REQUEST_IMAGE_MASK_INPUT_SCHEMA.parse(msg.input);
    if (!bridge.applyImageMask)
      throw new Error("Hosted masks require the server-owned PNG application route.");
    const context = {
      ...turnContext,
      bridge: {
        ...bridge,
        requestMask: async (path: string, instruction?: string) => {
          live();
          const png = await bridge.requestMask!(path, instruction);
          live();
          return png;
        },
        applyImageMask: async (
          proposal: Parameters<NonNullable<typeof bridge.applyImageMask>>[0],
        ) => {
          live();
          const result = await bridge.applyImageMask!(proposal);
          applications.set(msg.toolCallId, { name: msg.toolName, input: msg.input, result });
          persist();
          return result;
        },
      },
    };
    const selected = createRequestImageMaskTool({ brainPath, turn: context });
    const work = selected.execute(
      msg.toolCallId,
      msg.input,
      turnContext.signal!,
      undefined,
      undefined as never,
    );
    turnContext.pendingMutations?.add(work);
    try {
      const output = await work;
      const receipt = applications.get(msg.toolCallId);
      if (receipt && !turnContext.signal?.aborted) {
        receipt.output = output;
        persist();
      }
      return output;
    } finally {
      turnContext.pendingMutations?.delete(work);
    }
  }
  if (msg.toolName === "request_image_markup") {
    // The host writes the layer (#3975); its own application records the
    // receipt. A cancellation waits for the write it may have begun.
    live();
    const work = tool.execute(
      msg.toolCallId,
      msg.input,
      turnContext.signal!,
      undefined,
      undefined as never,
    );
    turnContext.pendingMutations?.add(work);
    try {
      return await work;
    } finally {
      turnContext.pendingMutations?.delete(work);
    }
  }
  return tool.execute(
    msg.toolCallId,
    msg.input,
    turnContext.signal!,
    undefined,
    undefined as never,
  );
}

/** Reads one granted document's server base. */
async function readBase(
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  { grants, executed }: PiWorkerRpcContext,
): Promise<unknown> {
  if (
    msg.toolName !== "brain_read_base" ||
    Object.keys(msg.input).length !== 1 ||
    typeof msg.input.path !== "string"
  ) {
    throw new Error("Malformed pi document-base request");
  }
  const grant = grants.get(msg.toolCallId);
  grants.delete(msg.toolCallId);
  // The grant covers the whole tool input (path plus any page range); the
  // server base request carries only its path, which must match exactly.
  if (
    !grant ||
    grant.name !== "brain_read_base" ||
    grantedReadBasePath(grant.input) !== msg.input.path
  ) {
    throw new Error("Pi document-base request has no matching server permission decision.");
  }
  if (!bridge.readBrainBase) throw new Error("No server document-base reader is available.");
  executed(msg).host = true;
  return bridge.readBrainBase(msg.input.path);
}

/** Sends one application to the server's authoritative route and keeps its receipt. */
async function apply(
  msg: PiWorkerRpc,
  bridge: BackendBridge,
  context: PiWorkerRpcContext,
): Promise<unknown> {
  const { executed, turn: turnContext } = context;
  const { applications, persist } = context.receipts;
  const input = brainApplicationInput.parse(msg.input);
  if (!bridge.applyBrain)
    throw new Error("No authoritative server application route is available for this turn.");
  executed(msg).host = true;
  // applyBrain binds the principal and turn on the server, validates exact
  // membership/approvals/aliases and rechecks revocation under its write lock.
  // The call's own id, so a card the host raises for this application names it (#5126).
  const pending = bridge.applyBrain(input, msg.toolCallId || undefined);
  turnContext.pendingMutations?.add(pending);
  try {
    const result = await pending;
    applications.set(msg.toolCallId, {
      name: BRAIN_APPLICATION_TOOLS[input.operation],
      input: msg.input,
      result,
    });
    persist();
    return result;
  } finally {
    turnContext.pendingMutations?.delete(pending);
  }
}

/** How many bash calls each session has dispatched under each id: a second while the first runs is another call (#5710). */
const shellAdmissions = new WeakMap<PiWorkerRpcContext, Map<string, number>>();

/** One handler per worker RPC method. */
export const PI_WORKER_RPC_HANDLERS: Readonly<Record<PiWorkerRpcMethod, PiWorkerRpcHandler>> = {
  unlock,
  lock,
  fileObservation,
  syncAuth,
  permission,
  bridge: bridgeCall,
  readBase,
  apply,
  admission: async (msg, bridge, context) => {
    for (const pending of pendingPiAdmission(context.turn, msg.toolName, msg.toolCallId))
      await pending;
    context.live();
    const grant = context.grants.get(msg.toolCallId);
    if (
      msg.toolName !== "bash" ||
      !grant ||
      grant.name !== msg.toolName ||
      grant.input !== JSON.stringify(msg.input)
    )
      throw new Error("Pi final admission has no exact permission grant");
    // Consume the server ticket before any wait; no concurrent RPC can replay it.

    context.grants.delete(msg.toolCallId);
    try {
      const validate = () => {
        context.turn.signal?.throwIfAborted();
        context.live();
        return revalidatePiAdmission(context.turn, msg.toolName, msg.toolCallId, msg.input);
      };
      await admitToolDispatch({
        inputSafety: bridge.inputSafety,
        toolUseId: msg.toolCallId,
        validate,
        pending: () => pendingPiAdmission(context.turn, msg.toolName, msg.toolCallId),
        dispatchesNow: true,
      });
      forgetPiAdmission(context.turn, msg.toolName, msg.toolCallId);
      // The command runs from here: its Network card window opens (#5710).
      let admitted = shellAdmissions.get(context);
      if (!admitted) shellAdmissions.set(context, (admitted = new Map()));
      const admission = (admitted.get(msg.toolCallId) ?? 0) + 1;
      admitted.set(msg.toolCallId, admission);
      bridge.shellNetwork?.begin(msg.toolCallId, admission);
      return { ok: true };
    } catch (error) {
      forgetPiAdmission(context.turn, msg.toolName, msg.toolCallId);
      await bridge.inputSafety?.refused?.(msg.toolCallId, true);
      throw error;
    }
  },
  safetyUnavailable: async (msg, bridge) => {
    if (msg.toolName || msg.toolCallId || Object.keys(msg.input).length)
      throw new Error("Malformed safety unavailable notice");
    await bridge.inputSafety?.unavailable?.();
    throw new Error("Unqualified Pi input transformations");
  },
  safetyResult: async (msg, bridge, context) => {
    if (
      Object.keys(msg.input).some(
        (key) => !["output", "segments", "outputStatus", "failed"].includes(key),
      ) ||
      (msg.input.failed !== undefined && typeof msg.input.failed !== "boolean") ||
      typeof msg.input.output !== "string" ||
      (msg.input.segments !== undefined &&
        (!Array.isArray(msg.input.segments) ||
          (msg.input.segments as unknown[]).some((v) => typeof v !== "string")))
    )
      throw resultLoss(new Error("Malformed safety result"));
    const execution = context.executed(msg);
    const bounded =
      execution.name === msg.toolName &&
      context.canFinalizeSafety?.(msg.toolName, msg.toolCallId) === true;
    const parsed = piOutputStatus.safeParse(msg.input.outputStatus);
    let status = parsed.success
      ? parsed.data
      : msg.input.outputStatus === undefined
        ? undefined
        : { complete: false };
    if (
      msg.toolName === "grep" &&
      (!status ||
        status.exitCode === undefined ||
        status.stderr === undefined ||
        status.truncated === undefined)
    )
      status = { complete: false };
    const workspaceRefusal =
      msg.input.failed === true && context.sandbox.brain && context.sandbox.areas
        ? workspaceWriteRefusal(
            context.sandbox as WorkerSandbox,
            msg.toolName,
            execution.input,
            undefined,
            msg.input.output,
          )
        : undefined;
    // The Network cards this shell call raised while it ran, whether it succeeded or not (#5710).
    const network =
      msg.toolName === "bash" ? (bridge.shellNetwork?.end(msg.toolCallId) ?? null) : null;
    const workspaceNote = [workspaceRefusal, network].filter(Boolean).join("\n\n") || undefined;
    // The Network note is host-authored and names hosts the command contacted, so it is not
    // recorded as the tool's input: it must not change what later connections are judged against.
    const output = workspaceRefusal
      ? `${msg.input.output}\n\n${workspaceRefusal}`
      : msg.input.output;
    const segments = msg.input.segments as string[] | undefined;
    await bridge.inputSafety?.result(
      msg.toolCallId,
      msg.toolName,
      output,
      bounded,
      workspaceRefusal && segments ? [...segments, workspaceRefusal] : segments,
      status,
    );
    context.live();
    return { ok: true, ...(workspaceNote ? { workspaceNote } : {}) };
  },
};

/**
 * The session's RPC dispatcher. A refused call, including one whose method
 * has no handler, rejects; the worker receives the refusal as its answer.
 */
export function createPiWorkerRpcDispatcher(
  context: PiWorkerRpcContext,
): (msg: PiWorkerRpc) => Promise<unknown> {
  let lastRpcId = 0;
  return (msg) => {
    // A tool already ran when its result arrives, and recording it only
    // restricts: a stopped turn still records it, then the post-record live
    // check refuses the worker. A report refused before it reaches the
    // collector leaves its chat a permanent gap instead (#3812).
    const result = msg.method === "safetyResult",
      safety = context.turn.bridge?.inputSafety;
    // Pi runs a call only on an "allow" answer, which the permission handler
    // gives only once the collector's last check passed (`permit`). Every
    // other answer, and every rejection (a replay, a stopped turn), refuses
    // the call's id at the collector, so no later request for it is admitted
    // or let run. Each permission request is one admission of its id, counted
    // before anything else, a replay included. Only a deny answer is this
    // host's denial before the call could run: for the id's only admission,
    // never allowed, it discharges the call's result obligation. A rejection
    // proves nothing (#3812).
    const permission = msg.method === "permission" && safety?.refused ? safety : undefined;
    // Every safety admission refusal a call gets before it runs is reported once,
    // here, with its exact text, whatever raised it and whether or not a collector
    // is attached (#5711). A file check after the operation ran is no admission refusal.
    const reportable =
      ["permission", "admission", "lock", "fileObservation"].includes(msg.method) &&
      !(
        msg.method === "fileObservation" &&
        (msg.input.phase === "read_end" || msg.input.phase === "write_end")
      );
    const report = (reason: unknown) => {
      if (reportable) reportSafetyRefusal(context.turn.bridge, msg.toolCallId, reason);
    };
    const reported = <T>(outcome: Promise<T>): Promise<T> =>
      outcome.then(
        (answer) => {
          const decision = answer as { behavior?: string; message?: unknown } | null;
          if (decision?.behavior === "deny") report(decision.message);
          return answer;
        },
        (error) => {
          const cause = error instanceof DeniedBeforeLiveError ? error.cause : error;
          report(cause instanceof Error ? cause.message : null);
          throw error;
        },
      );
    const done = permission?.trackHook?.(msg.toolCallId);
    const refuse = <T>(outcome: Promise<T>): Promise<T> =>
      (!permission
        ? outcome.catch((error) => {
            throw error instanceof DeniedBeforeLiveError ? error.cause : error;
          })
        : outcome.then(
            async (answer) => {
              if ((answer as { behavior?: string } | null)?.behavior !== "allow")
                await permission.refused!(msg.toolCallId, true);
              return answer;
            },
            async (error) => {
              const denied = error instanceof DeniedBeforeLiveError;
              if (denied) await permission.refused!(msg.toolCallId, true);
              else await permission.refused!(msg.toolCallId);
              throw denied ? error.cause : error;
            },
          )
      ).finally(() => done?.());
    try {
      permission?.admitting?.(msg.toolCallId, msg.toolName);
      if (!result || !safety) context.live();
      if (msg.id <= lastRpcId) throw resultLoss(new Error("Replayed pi worker RPC"));
      lastRpcId = msg.id;
      const bridge = context.turn.bridge!;
      const handler = Object.hasOwn(PI_WORKER_RPC_HANDLERS, msg.method)
        ? PI_WORKER_RPC_HANDLERS[msg.method]
        : undefined;
      if (!handler) throw new Error(`Unknown pi worker RPC method: ${String(msg.method)}`);
      const answer = handler(msg, bridge, context);
      return result && safety
        ? answer.catch((error) => keepResultLoss(safety, msg, error))
        : refuse(reported(answer));
    } catch (error) {
      return result && safety
        ? keepResultLoss(safety, msg, error)
        : refuse(reported(Promise.reject(error)));
    }
  };
}

/** Marks a result report refused before the collector saw it. A rejection
 * from the collector itself already left its own gap. */
const LOST = Symbol("pi safety result refused before its record");
function resultLoss(error: Error): Error {
  return Object.assign(error, { [LOST]: true });
}
async function keepResultLoss(
  safety: NonNullable<BackendBridge["inputSafety"]>,
  msg: PiWorkerRpc,
  error: unknown,
): Promise<never> {
  if ((error as { [LOST]?: boolean } | null)?.[LOST]) {
    // A loss notice that cannot commit is held by the host; the report is refused either way.
    try {
      await safety.lost?.(msg.toolCallId, msg.toolName, error);
    } catch {
      /* The host retains it in process. */
    }
  }
  throw error;
}

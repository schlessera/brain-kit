import { BRIDGE_MCP_PREFIX } from "@schlessera/brain-ui-sdk/tool-contracts";
import { workspaceWriteRefusal } from "@schlessera/brain-host-runtime";
import { NATIVE_WRITE_TOOLS, toolAvailabilityRefusal } from "./tool-availability.js";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  createWorkerFileObserver,
  NativeFileVersions,
  WORKER_AREA_ROOT,
  type ObservedWorkerFile,
} from "@schlessera/brain-host-runtime/internal";
import type { HookCallback, Options, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { outwardAdmissionRefusal } from "@schlessera/brain-ui-sdk/internal";
import {
  type CompiledWorkerCommandPolicy,
  compileWorkerCommandPolicy,
  denyWorkerCommand,
  requestPolicyPermission,
} from "@schlessera/brain-host-runtime";
import {
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
  safetyAdmissionRefusal,
  toolAdmissionSafety,
} from "@schlessera/brain-ui-sdk/server";
import {
  prepareOutwardPlan,
  commitOutwardPlan,
  observeOutwardPlan,
  OUTWARD_VOICE_REFUSAL,
  type OutwardPlan,
} from "@schlessera/brain-host-runtime/internal";
import type { DeploymentCapability, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import {
  admitToolDispatch,
  checkEditedApproval,
  createToolPermissionRequest,
  decideToolPermission,
  requestToolPermission,
  textParts,
  isCompletedAutonomousToolCall,
} from "@schlessera/brain-ui-sdk/server";

import { BRAIN_UPDATE_TOOL, lockKeyForTool, MUTATING_TOOL_MATCHER } from "./tool-policy.js";
import { nativeWriteOutsideBrain, resolvePlanReadPaths } from "./note-rule-reach.js";
import {
  readAdmissionSafety,
  reportSafetyRefusal,
  safetyAdmissionRefusalCause,
} from "@schlessera/brain-ui-sdk/server";
import type { TurnLockBinding } from "./turn-lock.js";
import { createAgentHook, createRtkHook } from "./input-rewrite-hooks.js";
import type { BackendLogFn } from "./options.js";

const NO_ALLOWED_TOOLS: ReadonlySet<string> = new Set();
const MUTATING_TOOL_RE = new RegExp(MUTATING_TOOL_MATCHER);
const GIT_CONFIG_INCLUDE_RE = /\[\s*include(?:if)?\b|\bworktreeconfig\b/i;
const GIT_CONFIG_CACHE_MAX_BYTES = 64 * 1024;
const OUTWARD_CACHE_MAX_ENTRIES = 64;
const OUTWARD_CLASSIFICATION_CACHE_MAX_ENTRIES = 128;

/**
 * Reads the exact bytes of `<root>/.git/config` when `.git` is a real directory
 * and `.git/config` is a small self-contained regular file (no includes or
 * worktree config). Returns null when uncertain so callers fail closed and
 * re-run live git remote resolution.
 */
function readGitConfigSnapshot(configRoot: string): { root: string; config: Buffer } | null {
  let root: string;
  try {
    root = realpathSync(configRoot);
  } catch {
    return null;
  }
  const gitDir = join(root, ".git");
  try {
    if (!lstatSync(gitDir).isDirectory()) return null;
  } catch {
    return null;
  }
  const configPath = join(gitDir, "config");
  let fd: number | undefined;
  try {
    fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > GIT_CONFIG_CACHE_MAX_BYTES) return null;
    const config = readFileSync(fd);
    if (config.length > GIT_CONFIG_CACHE_MAX_BYTES) return null;
    if (GIT_CONFIG_INCLUDE_RE.test(config.toString("utf8"))) return null;
    return { root, config };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Deep-enough copy so `commitOutwardPlan` mutations never bleed across callers. */
function cloneOutwardPlan(plan: OutwardPlan): OutwardPlan {
  return {
    ...plan,
    classification: {
      ...plan.classification,
      actions: plan.classification.actions.map((action) => ({ ...action })),
    },
    rules: [...plan.rules],
    ...(plan.pattern
      ? {
          pattern: Object.assign(
            new RegExp(plan.pattern.source, plan.pattern.flags),
            plan.pattern.effect !== undefined ? { effect: plan.pattern.effect } : {},
          ),
        }
      : {}),
  };
}

/** Structural translation of a bridge PermissionDecision into the SDK's PermissionResult. */
function toPermissionResult(
  decision: Awaited<ReturnType<typeof requestToolPermission>>,
): PermissionResult {
  if (decision.behavior === "allow") {
    // Omit updatedInput when the user approved unchanged so the SDK runs the
    // tool with its original input. Claude requires structural replacement;
    // pi's binding mutates in place.
    return decision.updatedInput !== undefined
      ? { behavior: "allow", updatedInput: decision.updatedInput }
      : { behavior: "allow" };
  }
  return { behavior: "deny", message: decision.message };
}

/** What one turn's permission wiring is built from (#2519). */
export interface PermissionWiringOptions {
  req: StartTurnRequest;
  /**
   * The session's retained per-deployment capabilities (#6503): a tool of any
   * other one is not in the roster and is refused on every path. Omitted, the
   * request's own roster decides.
   */
  capabilities?: readonly DeploymentCapability[];
  /** Hosted strict/voice natives stay registered but cannot gain execution authority. */
  denyNativeWrites?: boolean;
  allowedTools: readonly string[];
  confirmPatterns: readonly RegExp[];
  brainPath: string;
  turnLock: TurnLockBinding;
  /** The filtered environment this turn's subprocesses run with. */
  childEnv: NodeJS.ProcessEnv;
  /** Optional rewrite proven against this live worker, never the host PATH. */
  rewriteRtk?: (command: string) => Promise<string>;
  /** Where a withheld re-admission is recorded. */
  log: BackendLogFn;
  /** Host-held actual startup view, never worker-supplied authority. */
  configurationRoot?: () => string | undefined;
  /** Trusted host ledger and limits; never copied to worker initialization. */
  maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  fileVersions?: NativeFileVersions;
  observeFile?: (path: string) => ObservedWorkerFile | undefined;
  /**
   * Directories outside the brain this turn's worker sees as the same host
   * directories at the same paths: a shared bind, with no mount of the
   * worker's own at or under any part of one. A native write named under one
   * is beyond the Google note rule when it lands there, as the host sees it
   * (#6028, `nativeWriteOutsideBrain`). None by default, and a launched
   * worker's host names none: what frees its native writes is its own `/tmp`
   * under the turn's sandbox plan (#6062, ruling O2).
   */
  sharedDirectories?: readonly string[];
  /**
   * The places below `/tmp` the live worker mounts something of the host's at
   * (`LaunchedWorker.tmpMounts`, #6064), read at each check; undefined while no
   * worker is live or they are not known. Only with them is a name in the
   * worker's own `/tmp` beyond the Google note rule (`nativeWriteOutsideBrain`).
   */
  workerTmpMounts?: () => readonly string[] | undefined;
  /**
   * The deferred-question guard (#5691): denies every main-thread call once a
   * question of this turn deferred and its batch finished. Run among this
   * wiring's own hooks, so its deny is fenced and discharged like theirs.
   */
  askDeferralGuard?: HookCallback;
  /**
   * Test seam: where the first deny of each admission of a call is held while
   * that admission's PreToolUse hooks run (#6055). A fresh map by default.
   */
  firstDenials?: Map<string, FirstDenial>;
}

/** The first deny one admission of a call got, and how many of its PreToolUse hooks have returned (#6055). */
export interface FirstDenial {
  reason?: string;
  returned: number;
}

/**
 * A tool the enforced allowlist left out (StartTurnRequest.enforceAllowedTools):
 * no shortcut may admit it. Neither a rewrite hook's auto-allow nor a grant the
 * host remembered on a wider posture answers it; it needs its own decision.
 */
export function outsideEnforcedAllowlist(
  enforced: boolean,
  allowed: ReadonlySet<string>,
  toolName: string,
): boolean {
  return enforced && !allowed.has(toolName);
}

/**
 * The allowlist the PreToolUse confirmation gate evaluates against.
 *
 * PreToolUse historically checks confirm patterns even when a deployment
 * removes Bash from its allowlist (canUseTool then performs the tool grant).
 * Model that hook path as command-allowed to preserve the two runtime gates.
 *
 * BRAIN_UPDATE_TOOL is here for the same reason, and the reason is sharper:
 * the fallback card from canUseTool is kind "tool", which a remembered
 * "always allow" answers without showing anything (ws/bridge.ts refuses to
 * do that only for kind "command"). Without this line, a deployment that
 * NARROWED its allowlist would lose the archiving confirmation entirely
 * after one such grant — the tool removed from the allowlist behaving more
 * permissively than the tool left on it, which is the shape of #124.
 */
export function commandGateTools(allowed: Iterable<string>): Set<string> {
  const commandAllowed = new Set(allowed);
  commandAllowed.add("Bash");
  commandAllowed.add(BRAIN_UPDATE_TOOL);
  commandAllowed.add("mcp__brain__brain_update");
  return commandAllowed;
}

type PolicyDecision = Awaited<ReturnType<typeof requestPolicyPermission>>;

/**
 * The per-use command decision answers the tool grant as well only for a tool
 * the turn allowlisted; anything else still needs its own grantable card.
 */
export function reusablePerUseDecision(
  perUse: PolicyDecision | undefined,
  allowed: ReadonlySet<string>,
  toolName: string,
): PolicyDecision | undefined {
  return perUse && allowed.has(toolName) ? perUse : undefined;
}

/** A grant that kept the input a per-use approval edited still applies that edit. */
export function carryPerUseEdit(
  decision: PolicyDecision,
  perUse: PolicyDecision | undefined,
  input: Record<string, unknown>,
): PolicyDecision {
  return decision.behavior === "allow" &&
    decision.updatedInput === undefined &&
    perUse?.behavior === "allow" &&
    perUse.updatedInput !== undefined
    ? { behavior: "allow", updatedInput: input }
    : decision;
}

/** Native file observation: refusing a stale write, and recording what a read or write saw. */
export function createNativeFileGuards(options: PermissionWiringOptions) {
  const { req, brainPath } = options;
  const fileVersions = options.fileVersions ?? new NativeFileVersions();
  const legacyObserve =
    req.workerSandbox?.profile === "governed"
      ? createWorkerFileObserver({
          brain: brainPath,
          configurationRoot: brainPath,
          areas: [],
          maskPaths: req.workerSandbox.maskPaths,
        })
      : undefined;
  const filePath = (toolName: string, input: unknown): string | undefined => {
    if (!input || typeof input !== "object") return undefined;
    const value = input as Record<string, unknown>;
    const path = toolName === "NotebookEdit" ? value.notebook_path : value.file_path;
    return typeof path === "string" ? path : undefined;
  };
  const observedKeys = new Map<string, string>();
  let realBrain: string | undefined;
  try {
    realBrain = realpathSync(brainPath);
  } catch {
    realBrain = undefined;
  }
  const resolveKey = (path: string): string | undefined => {
    const remembered = observedKeys.get(path);
    if (remembered !== undefined) return remembered;
    const absolute = resolve(brainPath, path);
    const roots = realBrain && realBrain !== brainPath ? [brainPath, realBrain] : [brainPath];
    for (const root of roots) {
      const rel = relative(root, absolute);
      if (rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
    }
    for (const area of req.workerSandbox?.areas ?? []) {
      const alias = resolve(WORKER_AREA_ROOT, area.name),
        suffix = relative(alias, absolute);
      if (suffix && suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix))
        return `${area.rel}/${suffix}`;
    }
    return undefined;
  };
  const observation = (path: string): ObservedWorkerFile | undefined => {
    const result = (options.observeFile ?? legacyObserve)?.(path);
    if (result) return result;
    const key = resolveKey(path);
    return key !== undefined ? { key, version: { status: "unavailable" } } : undefined;
  };
  const nativeRefusal = async (toolName: string, input: unknown): Promise<string | null> => {
    if (req.autonomous || !NATIVE_WRITE_TOOLS.includes(toolName)) return null;
    const path = filePath(toolName, input),
      current = path ? observation(path) : undefined;
    if (!current) return null;
    if (path) observedKeys.set(path, current.key);
    const refusal = fileVersions.check(current.key, current.version);
    if (refusal) return refusal;
    try {
      await fileVersions.beginWrite(current.key);
    } catch {
      return "The host could not retain this write observation. Nothing was written; retry when host storage is available.";
    }
    return null;
  };
  const beginNativeRead: HookCallback = async (hookInput) => {
    if (
      req.autonomous ||
      req.signal.aborted ||
      hookInput.hook_event_name !== "PreToolUse" ||
      hookInput.tool_name !== "Read"
    )
      return { continue: true };
    const path = filePath(hookInput.tool_name, hookInput.tool_input),
      current = path ? observation(path) : undefined;
    if (current) {
      if (path) observedKeys.set(path, current.key);
      try {
        await fileVersions.beginRead(hookInput.tool_use_id, current.key, current.version);
      } catch {
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "The host could not retain this read observation. Nothing was read; retry when host storage is available.",
          },
        };
      }
    }
    return { continue: true };
  };
  const finishNativeFile: HookCallback = async (hookInput) => {
    if (
      req.autonomous ||
      (hookInput.hook_event_name !== "PostToolUse" &&
        hookInput.hook_event_name !== "PostToolUseFailure")
    )
      return { continue: true };
    const path = filePath(hookInput.tool_name, hookInput.tool_input);
    if (hookInput.tool_name === "Read") {
      const succeeded =
        hookInput.hook_event_name === "PostToolUse" &&
        !req.signal.aborted &&
        ["text", "image", "notebook", "pdf", "parts"].includes(
          (hookInput.tool_response as { type?: string } | null)?.type ?? "",
        );
      const current = succeeded && path ? observation(path) : undefined;
      await fileVersions.finishRead(
        hookInput.tool_use_id,
        current?.version ?? { status: "unavailable" },
        succeeded,
      );
    } else if (
      path &&
      hookInput.hook_event_name === "PostToolUse" &&
      NATIVE_WRITE_TOOLS.includes(hookInput.tool_name)
    ) {
      const response = hookInput.tool_response as {
        content?: unknown;
        originalFile?: unknown;
        oldString?: unknown;
        newString?: unknown;
        replaceAll?: unknown;
        staged?: unknown;
      } | null;
      if (response?.staged === true) return { continue: true };
      // The installed native Write/Edit response names the bytes it wrote.
      // Do not substitute a newer peer version observed after its result.
      let written: string | undefined;
      if (hookInput.tool_name === "Write" && typeof response?.content === "string")
        written = response.content;
      if (
        hookInput.tool_name === "Edit" &&
        typeof response?.originalFile === "string" &&
        typeof response.oldString === "string" &&
        typeof response.newString === "string"
      ) {
        // Rebuilt literally, as the runtime applies an Edit: a string
        // replacement would expand `$` sequences in newString (#2486).
        const newString = response.newString;
        if (response.originalFile.includes(response.oldString))
          written = response.replaceAll
            ? response.originalFile.replaceAll(response.oldString, () => newString)
            : response.originalFile.replace(response.oldString, () => newString);
      }
      if (written !== undefined) {
        const key = resolveKey(path);
        if (key !== undefined)
          await fileVersions.remember(
            key,
            createHash("sha256").update(written, "utf8").digest("hex"),
          );
      } else {
        const current = observation(path);
        if (current) await fileVersions.finishWrite(current.key, current.version);
      }
    }
    return { continue: true };
  };
  return { nativeRefusal, beginNativeRead, finishNativeFile };
}

/** Everything the permission callbacks below share for one turn. */
export type PermissionContext = ReturnType<typeof createPermissionContext>;

export function createPermissionContext(
  options: PermissionWiringOptions,
  nativeRefusal: (toolName: string, input: unknown) => Promise<string | null>,
) {
  const { req, allowedTools, brainPath, turnLock, log } = options;
  const nativeAuthorityRefusal = (name: string): string | undefined =>
    options.denyNativeWrites && NATIVE_WRITE_TOOLS.includes(name)
      ? "Native file writes are unavailable in this turn's profile or voice posture. Use the permitted server application tools instead."
      : undefined;
  const commandPolicy: CompiledWorkerCommandPolicy = compileWorkerCommandPolicy(
    req.autonomous ? undefined : req.workerSandbox?.commandPolicy,
  );
  const confirmPatterns = [...options.confirmPatterns, ...commandPolicy.confirm];
  // Pure stateless shell-command classification cache scoped to this turn.
  // Never caches approvals, taint, admission safety or git remote resolutions.
  const outwardClassificationCache = new Map<string, OutwardPlan["classification"]>();
  const classifyTool = (toolName: string, input: unknown): OutwardPlan["classification"] => {
    if (req.autonomous) return { kind: "unknown", actions: [] };
    if (
      toolName === "Bash" &&
      input &&
      typeof input === "object" &&
      typeof (input as { command?: unknown }).command === "string"
    ) {
      const cmd = (input as { command: string }).command;
      let cached = outwardClassificationCache.get(cmd);
      if (!cached) {
        // With no allow rules, taint or configurationRoot this only classifies.
        cached = prepareOutwardPlan({
          toolName: "Bash",
          shellToolName: "Bash",
          input: { command: cmd },
        }).classification;
        if (outwardClassificationCache.size >= OUTWARD_CLASSIFICATION_CACHE_MAX_ENTRIES)
          outwardClassificationCache.clear();
        outwardClassificationCache.set(cmd, cached);
      }
      return cached;
    }
    return prepareOutwardPlan({ toolName, shellToolName: "Bash", input }).classification;
  };
  const hasOutwardActions = (toolName: string, input: unknown): boolean =>
    classifyTool(toolName, input).actions.length > 0;
  // Per-turn memoization of untainted git_push remote resolutions keyed by exact
  // command, validated synchronously against live taint/safety and the exact bytes
  // of `.git/config` on every lookup. Approvals and taint decisions are NEVER cached.
  const outwardCache = new Map<
    string,
    { configRoot: string; snapshotRoot: string; config: Buffer; plan: OutwardPlan }
  >();
  const outward = (
    toolName: string,
    input: unknown,
    safety: AdmissionSafety | undefined = req.bridge.admissionSafety,
  ): OutwardPlan => {
    const classification = classifyTool(toolName, input);
    if (classification.actions.length === 0) {
      return {
        classification: { ...classification, actions: [] },
        rules: [],
        tainted: false,
        needsApproval: false,
        voiceRefusal: false,
      };
    }
    const configRoot =
      options.configurationRoot?.() ??
      (req.workerSandbox?.profile === "governed" ? brainPath : undefined);
    const allow = req.workerSandbox?.commandPolicy?.outwardAllow;
    const taint = req.workerSandbox?.commandPolicy?.taint;
    const command =
      toolName === "Bash" &&
      !req.autonomous &&
      req.posture !== "voice" &&
      allow?.length &&
      configRoot &&
      input &&
      typeof input === "object" &&
      typeof (input as { command?: unknown }).command === "string"
        ? (input as { command: string }).command
        : undefined;
    const snapshotSource = options.maintenance?.startupView?.root ?? configRoot;
    let beforeSnapshot: { root: string; config: Buffer } | null | undefined;
    if (command !== undefined) {
      const cached = outwardCache.get(command);
      if (cached) {
        // Always re-read live taint/safety synchronously before reusing any plan.
        const tainted = safety ? readAdmissionSafety(safety)!.restricted : taint?.() != null;
        if (!tainted && snapshotSource) {
          beforeSnapshot = readGitConfigSnapshot(snapshotSource);
          if (
            beforeSnapshot &&
            cached.configRoot === configRoot &&
            cached.snapshotRoot === beforeSnapshot.root &&
            cached.config.equals(beforeSnapshot.config)
          ) {
            return cloneOutwardPlan(cached.plan);
          }
        }
      } else if (snapshotSource) {
        beforeSnapshot = readGitConfigSnapshot(snapshotSource);
      }
    }
    const plan = prepareOutwardPlan({
      toolName,
      shellToolName: "Bash",
      input,
      allow,
      taint,
      safety,
      autonomous: Boolean(req.autonomous),
      voice: req.posture === "voice",
      configurationRoot: configRoot,
      maskPaths: req.workerSandbox?.maskPaths,
      maintenance: options.maintenance,
    });
    if (
      command !== undefined &&
      configRoot &&
      snapshotSource &&
      beforeSnapshot &&
      !plan.tainted &&
      !plan.classification.opaque &&
      plan.classification.actions.some(
        (action) => action.action === "git_push" && action.remote && !action.historyRewrite,
      ) &&
      plan.classification.actions.every((action) => !action.gitOptions?.length)
    ) {
      // Only populate when `.git/config` stayed identical across the maintenance spawn.
      const afterSnapshot = readGitConfigSnapshot(snapshotSource);
      if (
        afterSnapshot &&
        afterSnapshot.root === beforeSnapshot.root &&
        afterSnapshot.config.equals(beforeSnapshot.config)
      ) {
        if (outwardCache.size >= OUTWARD_CACHE_MAX_ENTRIES) outwardCache.clear();
        outwardCache.set(command, {
          configRoot,
          snapshotRoot: beforeSnapshot.root,
          config: beforeSnapshot.config,
          plan: cloneOutwardPlan(plan),
        });
      }
    }
    return plan;
  };
  const observe = (
    plan: ReturnType<typeof outward>,
    toolName: string,
    input: unknown,
    toolUseId: string,
    decision: Parameters<typeof observeOutwardPlan>[1]["decision"],
  ) => observeOutwardPlan(plan, { bridge: req.bridge, toolName, input, toolUseId, decision });
  // Only a host-completed per-use admission, with exact input identity, may
  // suppress the same command card when the runtime subsequently asks for its
  // separate tool grant. Its approval-time facade and snapshot travel with
  // it: the callback must never rebase an old card on a fresh revision.
  // Never borrowed across turns, retries or edited input.
  const shownOutward = new Map<
    string,
    { tool: string; input: string; safety?: AdmissionSafety; snapshot?: AdmissionSafetySnapshot }
  >();
  const outwardAdmissions = new Map<
    string,
    { input: string; kind: "per-use" | "standing"; toolName: string }
  >();

  const denyCommand = (toolName: string, input: unknown, toolUseId: string) => {
    const refusal =
      backgroundBashRefusal(toolName, input) ??
      denyWorkerCommand(commandPolicy, {
        bridge: req.bridge,
        toolName,
        shellToolName: "Bash",
        input,
        toolUseId,
      });
    if (refusal) {
      const classification = classifyTool(toolName, input);
      observe(
        classification.actions.length === 0
          ? {
              classification: { ...classification, actions: [] },
              rules: [],
              tainted: false,
              needsApproval: false,
              voiceRefusal: false,
            }
          : prepareOutwardPlan({
              toolName,
              shellToolName: "Bash",
              input,
              taint: req.workerSandbox?.commandPolicy?.taint,
              autonomous: Boolean(req.autonomous),
            }),
        toolName,
        input,
        toolUseId,
        "refused",
      );
    }
    return refusal;
  };
  const allowed = new Set(allowedTools);
  const updateName = (name: string) =>
    name === "mcp__brain__brain_update" ? name : BRAIN_UPDATE_TOOL;
  const routed = (name: string) =>
    Boolean(req.bridge.applyBrain) &&
    [
      "brain_add",
      "brain_update",
      "brain_archive",
      "write_file",
      "edit_file",
      "apply_staged_changes",
    ].some((tool) => name === `${BRIDGE_MCP_PREFIX}${tool}`);
  // The turn declared its allowlist is a boundary, not merely an auto-allow
  // list (StartTurnRequest.enforceAllowedTools). Everything below that would
  // otherwise admit a tool WITHOUT a permission decision is evaluated against
  // this first — the two rewrite hooks here, and the host's remembered-grant
  // lookup, which is told through the request rather than guessed at.
  const enforced = req.enforceAllowedTools === true;
  // Nothing in this turn can answer a card (StartTurnRequest.noGrantSurface),
  // so every request the paths below raise is refused where it is raised
  // rather than put to the bridge, which would park it until the turn budget
  // expires. Passed to the shared gate rather than decided here: both request
  // kinds go through it, and the refusal is the same fact in both.
  const permissionOptions = { noGrantSurface: req.noGrantSurface === true };
  const withheld = (toolName: string): void => {
    log("warn", "allowlist enforced: withheld an input-rewrite auto-allow", {
      "tool.name": toolName,
    });
  };
  const commandAllowed = commandGateTools(allowed);
  /**
   * The host's Google note rule (#5126) on a write this backend runs itself.
   * It reaches only writes into the brain (#6028, ruling O1): a native
   * writer whose target lands outside the brain in a directory the worker
   * shares with the host (review F2), or that, under the turn's sandbox plan,
   * names a place in the worker's own `/tmp` outside the brain and every
   * place the launcher mounts there (#6062, ruling O2), is not asked about.
   * A file the answer links there is asked about before it is copied into
   * the brain (`turnPromotion`, `./worker-spawn.ts`).
   */
  let cachedReadPaths: readonly string[] | undefined;
  let cachedReadPathsSource: readonly string[] | undefined;
  const noteRulePlan = () => {
    const sandbox = req.workerSandbox;
    if (!sandbox) return undefined;
    return {
      brain: sandbox.brain,
      readPaths: sandbox.readPaths,
      resolvedReadPaths: () => {
        if (cachedReadPaths === undefined || cachedReadPathsSource !== sandbox.readPaths) {
          cachedReadPathsSource = sandbox.readPaths;
          cachedReadPaths = resolvePlanReadPaths(sandbox.readPaths);
        }
        return cachedReadPaths;
      },
    };
  };
  const googleNoteRule = async (write: {
    toolUseId: string;
    toolName: string;
    input: unknown;
  }): Promise<string | null> => {
    const rule = req.bridge.googleNoteRule;
    if (!rule) return null;
    return nativeWriteOutsideBrain(
      write.toolName,
      write.input,
      brainPath,
      options.sharedDirectories ?? [],
      noteRulePlan(),
      options.workerTmpMounts?.(),
    )
      ? null
      : ((await rule(write)) ?? null);
  };

  /** Re-run the shared policy on an approval's edited input (#145). */
  const recheckEdit = (
    toolName: string,
    originalInput: unknown,
    editedInput: unknown,
    toolUseId: string,
  ): string | null => {
    const denied = denyCommand(toolName, editedInput, toolUseId);
    if (denied) return denied;
    const safety = toolAdmissionSafety(req.bridge, toolUseId, toolName);
    const originalPlan = outward(toolName, originalInput, safety),
      editedPlan = outward(toolName, editedInput, safety);
    if (editedPlan.voiceRefusal) {
      observe(editedPlan, toolName, editedInput, toolUseId, "refused");
      return OUTWARD_VOICE_REFUSAL;
    }
    const refusal = checkEditedApproval({
      toolName,
      shellToolName: "Bash",
      updateToolName: updateName(toolName),
      confirmPatterns: [
        ...confirmPatterns,
        ...[originalPlan.pattern, editedPlan.pattern].filter((pattern) => pattern !== undefined),
      ],
      originalInput,
      editedInput,
    });
    if (refusal) {
      observe(editedPlan, toolName, editedInput, toolUseId, "refused");
      log("warn", "approval edited into a call its card did not confirm; refused", {
        "tool.name": toolName,
      });
    }
    return refusal;
  };
  return {
    req,
    capabilities: options.capabilities,
    brainPath,
    turnLock,
    log,
    nativeAuthorityRefusal,
    nativeRefusal,
    commandPolicy,
    confirmPatterns,
    hasOutwardActions,
    outward,
    observe,
    shownOutward,
    outwardAdmissions,
    denyCommand,
    allowed,
    updateName,
    routed,
    enforced,
    permissionOptions,
    withheld,
    commandAllowed,
    recheckEdit,
    googleNoteRule,
  };
}

// DO NOT WEAKEN THIS INTO A FALLTHROUGH. Withholding OUR shortcuts is not
// enough: AT LEAST three things outside this file admit a tool before
// canUseTool is reached, so "it is off the allowlist, the callback will
// catch it" is false. Three is what has been measured, not a closed set —
// an ordinal here would go stale the next time someone probes. Each is
// measured against the runtime MEASURED_RUNTIME names (measured-runtime.ts),
// with an EMPTY allowedTools, by scripts/measure/measure-claude-runtime.ts; what is
// NOT a bypass is recorded too, because guessing at this once already put a
// wrong mechanism here.
//
// 1. The runtime's safe-command classifier, on the command's SHAPE. `echo
//    hi` ran and the callback was never consulted; `touch <path>`, same
//    harness, went through it. Picking the wrong probe command hides this.
// 2. A built-in tool permitted without the callback at all. `ToolSearch`
//    executed twice with nothing on the allowlist and no hook registered.
// 3. A PreToolUse hook in the PROJECT SETTINGS this backend loads
//    (`settingSources: ["project"]` in sdk-options.ts) returning
//    `permissionDecision: "allow"`. That file lives in the brain repo,
//    which is the turn's cwd, and Write/Edit are on the default allowlist —
//    so a wide-posture turn can write it and re-widen every later narrow
//    one. Enforcement therefore cannot be a property of configuration.
//    It is a GRANTING vector only: an in-process PreToolUse deny still wins
//    over it, measured, so a hook that refuses cannot be talked out of it.
//
// What does NOT skip the callback, in those same project settings:
// `permissions.allow` rules, and `permissions.defaultMode:
// "bypassPermissions"`. Both were tried; canUseTool was still consulted.
//
// An explicit "ask" beats all three — measured for each, and for the
// settings hook with a canUseTool deny then holding — and it leaves another
// hook's updatedInput intact, so the rewrites still reach the decision.
// Allowlist escalation remains declaration-scoped. Interactive calls also
// receive unconditional availability refusals, including auto-allowed tools.
export function enforcementHookFor(ctx: PermissionContext): HookCallback {
  const { req, capabilities, allowed, enforced } = ctx;
  return async (hookInput) => {
    const safety =
      hookInput.hook_event_name === "PreToolUse"
        ? toolAdmissionSafety(req.bridge, hookInput.tool_use_id, hookInput.tool_name)
        : req.bridge.admissionSafety;
    const snapshot = readAdmissionSafety(safety);
    if (hookInput.hook_event_name === "PreToolUse") {
      const unavailable = toolAvailabilityRefusal(req, hookInput.tool_name, capabilities);
      if (unavailable)
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: unavailable,
          },
        };
    }
    if (
      hookInput.hook_event_name === "PreToolUse" &&
      (req.signal.aborted ||
        isCompletedAutonomousToolCall(req.autonomous, hookInput.tool_name, hookInput.tool_input))
    ) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: req.signal.aborted
            ? "Turn cancelled before tool admission."
            : "This call already completed before yielding; inspect its retained result instead of replaying it.",
        },
      };
    }
    // An index reader runs only once the host has indexed every application
    // committed before it; a failed update refuses it rather than serve stale results.
    const mutating =
      hookInput.hook_event_name === "PreToolUse" &&
      !ctx.routed(hookInput.tool_name) &&
      MUTATING_TOOL_RE.test(hookInput.tool_name);
    if (hookInput.hook_event_name === "PreToolUse" && !mutating && req.bridge.awaitIndex) {
      try {
        await req.bridge.awaitIndex(
          hookInput.tool_name,
          hookInput.tool_input as Record<string, unknown> | undefined,
        );
      } catch (error) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              error instanceof Error
                ? error.message
                : "The search index could not be brought up to date.",
          },
        };
      }
    }
    if (hookInput.hook_event_name === "PreToolUse" && !mutating && req.bridge.inputSafety) {
      try {
        await req.bridge.inputSafety.begin(
          hookInput.tool_use_id,
          hookInput.tool_name,
          hookInput.tool_input as Record<string, unknown>,
          hookInput.cwd ? { cwd: hookInput.cwd } : undefined,
        );
      } catch (error) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              error instanceof Error ? error.message : "Safety recording unavailable",
          },
        };
      }
    }
    for (const pending of safety?.pendingRecording?.(snapshot, req.signal) ?? []) await pending;
    const stale = safetyAdmissionRefusal(safety, snapshot);

    if (stale)
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: stale,
        },
      };
    if (
      hookInput.hook_event_name !== "PreToolUse" ||
      !outsideEnforcedAllowlist(enforced, allowed, hookInput.tool_name)
    ) {
      return { continue: true };
    }
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: `Tool "${hookInput.tool_name}" is outside this turn's enforced allowlist, so it cannot run until someone decides it.`,
      },
    };
  };
}

/** The SDK callback for a call nothing auto-allowed: the grantable card, then the write lock. */
export function canUseToolFor(ctx: PermissionContext): NonNullable<Options["canUseTool"]> {
  const {
    req,
    capabilities,
    brainPath,
    turnLock,
    nativeAuthorityRefusal,
    nativeRefusal,
    commandPolicy,
    confirmPatterns,
    outward,
    observe,
    shownOutward,
    outwardAdmissions,
    denyCommand,
    allowed,
    routed,
    enforced,
    permissionOptions,
    recheckEdit,
    googleNoteRule,
  } = ctx;
  return async (toolName, input, opts) => {
    if (req.signal.aborted || isCompletedAutonomousToolCall(req.autonomous, toolName, input))
      return {
        behavior: "deny",
        message: "Cancelled or already completed autonomous call; no replay.",
      };
    const nativeDenied = nativeAuthorityRefusal(toolName);
    if (nativeDenied) return { behavior: "deny", message: nativeDenied };
    const unavailable = toolAvailabilityRefusal(req, toolName, capabilities);
    if (unavailable) return { behavior: "deny", message: unavailable };
    const denied = denyCommand(toolName, input, opts.toolUseID);
    if (denied) return { behavior: "deny", message: denied };
    if (routed(toolName)) return { behavior: "allow" };
    // The PreToolUse hook below may already hold the write lock for this tool
    // use (it fires before permission evaluation). Don't keep the lock across
    // the (possibly long) approval wait — release it now and re-acquire only
    // once the tool is actually approved.
    turnLock.releaseForTool(opts.toolUseID);
    const signal = opts.signal ? AbortSignal.any([req.signal, opts.signal]) : req.signal;
    const cached = shownOutward.get(opts.toolUseID);
    const shown = cached?.tool === toolName && cached.input === JSON.stringify(input);
    const safety = shown
      ? cached.safety
      : toolAdmissionSafety(req.bridge, opts.toolUseID, toolName);
    let snapshot = shown ? cached.snapshot : readAdmissionSafety(safety);
    if (!shown) {
      let waited = false;
      for (const pending of safety?.pendingRecording?.(snapshot, signal) ?? []) {
        waited = true;
        await pending;
      }
      if (signal.aborted)
        return { behavior: "deny", message: "Turn cancelled before tool admission." };
      if (waited || (snapshot && !snapshot.recordingAvailable)) {
        const refusal = safetyAdmissionRefusal(safety, snapshot);
        if (refusal) return { behavior: "deny", message: refusal };
        snapshot = readAdmissionSafety(safety);
      }
    }
    const outwardPlan = outward(toolName, input, safety);
    if (outwardPlan.voiceRefusal) {
      observe(outwardPlan, toolName, input, opts.toolUseID, "refused");
      return { behavior: "deny", message: OUTWARD_VOICE_REFUSAL };
    }
    shownOutward.delete(opts.toolUseID);
    outwardAdmissions.delete(opts.toolUseID);

    let perUseDecision: Awaited<ReturnType<typeof requestPolicyPermission>> | undefined;
    if (outwardPlan.pattern && !shown) {
      const approval = { kind: "command" as const, reason: outwardPlan.pattern.effect! };
      const request = createToolPermissionRequest({
        toolUseId: opts.toolUseID,
        toolName,
        input,
        description: approval.reason,
        approval,
      });
      perUseDecision = await requestPolicyPermission(commandPolicy, {
        bridge: { ...req.bridge, admissionSafety: safety },
        request,
        permission: permissionOptions,
        shellToolName: "Bash",
        signal: req.signal,
      });
      if (perUseDecision.behavior === "deny") {
        observe(outwardPlan, toolName, input, opts.toolUseID, perUseDecision);
        return toPermissionResult(perUseDecision);
      }
      if (perUseDecision.updatedInput !== undefined) {
        const refusal = recheckEdit(toolName, input, perUseDecision.updatedInput, opts.toolUseID);
        if (refusal) return { behavior: "deny", message: refusal };
        input = perUseDecision.updatedInput;
      }
    }
    const approval = decideToolPermission({
      toolName,
      shellToolName: "Bash",
      input,
      // Reaching canUseTool is itself Claude's signal that this call was not
      // auto-allowed. Model that runtime fact explicitly so direct callback
      // invocation has the same behaviour as the SDK path.
      allowedTools: NO_ALLOWED_TOOLS,
      confirmPatterns,
    });
    // The empty runtime allowlist above always produces a tool approval.
    if (!approval) throw new Error("unreachable permission decision");
    const request = createToolPermissionRequest({
      toolUseId: opts.toolUseID,
      toolName,
      input,
      description: opts.description,
      approval,
      // The host answers this one on its own merits: reaching here means the
      // turn's allowlist left the tool out, and under enforcement a grant
      // remembered on a wider posture is not an answer to it.
      outsideEnforcedAllowlist: outsideEnforcedAllowlist(enforced, allowed, toolName),
    });
    const decision = carryPerUseEdit(
      reusablePerUseDecision(perUseDecision, allowed, toolName) ??
        (await requestPolicyPermission(commandPolicy, {
          bridge: { ...req.bridge, admissionSafety: safety },
          request,
          permission: permissionOptions,
          shellToolName: "Bash",
          signal: req.signal,
        })),
      perUseDecision,
      input,
    );
    // An edit is re-checked before it is applied: the card was a grant for
    // the input it showed, and an edit into a call that needs a per-use
    // confirmation — one the PreToolUse hook raised for nothing, because it
    // saw the original — must not ride in on that grant.
    if (decision.behavior === "allow" && decision.updatedInput !== undefined) {
      const refusal = recheckEdit(toolName, input, decision.updatedInput, opts.toolUseID);
      if (refusal) return { behavior: "deny", message: refusal };
    }
    // The Google note rule (#5126 review F2), on the input that will run and
    // before the lock: a permission answer may have replaced the input the
    // PreToolUse hook checked, and another hook may have rewritten it. The
    // host binds a card's consent to the call and the exact input it was
    // raised for, so the same input the hook already asked about goes on.
    if (decision.behavior === "allow") {
      const effective = decision.updatedInput ?? input;
      const note = await googleNoteRule({
        toolUseId: opts.toolUseID,
        toolName,
        input: effective,
      });
      if (note) {
        observe(outwardPlan, toolName, effective, opts.toolUseID, "refused");
        return { behavior: "deny", message: note };
      }
    }
    // A mutating tool runs inside this subprocess the moment we return
    // "allow", so take its lock BEFORE allowing and hold it until the tool's
    // result frame is observed (see the stream loop) or the turn ends. Denials
    // and lock-free tools take nothing. The approved input is what will
    // execute, so the key is computed from it.
    if (decision.behavior === "allow") {
      const effectiveInput = decision.updatedInput ?? input;
      const acquired = await turnLock.acquireForTool(
        opts.toolUseID,
        lockKeyForTool(toolName, effectiveInput, brainPath),
      );
      if (!acquired.ok) return { behavior: "deny", message: acquired.reason };
      const stale = await nativeRefusal(toolName, effectiveInput);
      if (!stale) {
        try {
          await req.bridge.inputSafety?.begin(opts.toolUseID, toolName, effectiveInput);
        } catch (error) {
          turnLock.releaseForTool(opts.toolUseID);
          return {
            behavior: "deny",
            message: error instanceof Error ? error.message : "Safety recording unavailable",
          };
        }
      }
      if (stale) {
        turnLock.releaseForTool(opts.toolUseID);
        return { behavior: "deny", message: stale };
      }
      for (const pending of safety?.pendingRecording?.(snapshot, signal) ?? []) await pending;
      const finalPlan = outward(toolName, effectiveInput, safety);
      const approved = shown || (outwardPlan.needsApproval && perUseDecision?.behavior === "allow");
      const refusal = commitOutwardPlan(finalPlan, {
        bridge: req.bridge,
        safety,
        before: snapshot,
        approved,
        signal,
      });
      observe(finalPlan, toolName, effectiveInput, opts.toolUseID, refusal ? "refused" : decision);
      if (refusal) {
        turnLock.releaseForTool(opts.toolUseID);
        return { behavior: "deny", message: refusal };
      }
      if (approved || finalPlan.rules.some(Boolean)) {
        outwardAdmissions.set(opts.toolUseID, {
          toolName,
          input: JSON.stringify(effectiveInput),
          kind: approved ? "per-use" : "standing",
        });
      }
    } else {
      observe(outward(toolName, input), toolName, input, opts.toolUseID, decision);
    }
    return toPermissionResult(decision);
  };
}

// The write lock CANNOT live in canUseTool alone: the SDK auto-allows every
// tool listed in `allowedTools` without invoking the callback (it warns
// CLAUDE_SDK_CAN_USE_TOOL_SHADOWED), and the default allowlist contains all
// mutating tools. PreToolUse fires before every tool execution — auto-allowed
// or approved — and the SDK awaits it, so acquiring here serializes writes
// across turns no matter which permission path admitted the tool.
export function mutatingHookFor(ctx: PermissionContext): HookCallback {
  const {
    req,
    capabilities,
    brainPath,
    turnLock,
    nativeAuthorityRefusal,
    nativeRefusal,
    commandPolicy,
    confirmPatterns,
    outward,
    observe,
    shownOutward,
    outwardAdmissions,
    denyCommand,
    updateName,
    routed,
    permissionOptions,
    commandAllowed,
    recheckEdit,
    googleNoteRule,
  } = ctx;
  return async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") {
      return { continue: true };
    }
    if (req.signal.aborted)
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Turn cancelled before tool admission.",
        },
      };
    const nativeDenied = nativeAuthorityRefusal(hookInput.tool_name);
    if (nativeDenied)
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: nativeDenied,
        },
      };
    const unavailable = toolAvailabilityRefusal(req, hookInput.tool_name, capabilities);
    if (unavailable)
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: unavailable,
        },
      };
    const denied = denyCommand(hookInput.tool_name, hookInput.tool_input, hookInput.tool_use_id);
    if (denied)
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: denied,
        },
      };
    if (routed(hookInput.tool_name)) return { continue: true };
    // The registered matcher includes every brain MCP name. The classifier
    // decides the actual key, including null for named read-only tools.

    // Confirmation for an auto-allowed call that is destructive anyway: a Bash
    // command matching a configured pattern, or a brain_update that archives.
    // It happens HERE, not in canUseTool, because both tools are auto-allowed,
    // so canUseTool is never consulted for them — this hook is the only place
    // such a call is seen before it runs. The decision itself is the shared
    // one; this is just its runtime binding.
    //
    // Allowlisting is not the only reason it belongs here. This backend loads
    // the brain repo's project settings (`settingSources: ["project"]`, `sdk-options.ts`),
    // and a hook
    // declared in those can answer a call before canUseTool is reached at all
    // — #124 has the measurements. This hook fires either way. None of that
    // makes the confirmation containment: an agent that can write the repo
    // can always reach the same effect another way, which is the posture
    // DEFAULT_CONFIRM_BASH_PATTERNS states in full.
    //
    // Any OTHER call that is not auto-allowed yields kind "tool" here and is
    // left alone: canUseTool raises its grantable card, and asking twice for
    // one tool use would be worse than either card on its own. Bash and
    // brain_update are the two exceptions above, deliberately: for them a
    // narrowed allowlist gets both gates, because the grantable card alone is
    // rememberable and the per-use one is not.
    //
    // Asked BEFORE the lock is taken — a user deliberating for ten minutes
    // must not hold the write lock against every other session that whole time.
    const safety = toolAdmissionSafety(req.bridge, hookInput.tool_use_id, hookInput.tool_name);
    const outwardPlan = outward(hookInput.tool_name, hookInput.tool_input, safety);
    const snapshot = readAdmissionSafety(safety);
    if (outwardPlan.voiceRefusal) {
      observe(
        outwardPlan,
        hookInput.tool_name,
        hookInput.tool_input,
        hookInput.tool_use_id,
        "refused",
      );
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: OUTWARD_VOICE_REFUSAL,
        },
      };
    }
    const approval = decideToolPermission({
      toolName: hookInput.tool_name,
      shellToolName: "Bash",
      updateToolName: updateName(hookInput.tool_name),
      input: hookInput.tool_input,
      allowedTools: commandAllowed,
      confirmPatterns: [...confirmPatterns, ...(outwardPlan.pattern ? [outwardPlan.pattern] : [])],
    });
    /** The input an approved edit replaced the call's with, if any. */
    let edited: Record<string, unknown> | undefined;
    if (approval?.kind === "command") {
      // A per-use confirmation, not a tool grant — the host must never
      // remember it as "always allow Bash" or "always allow brain_update".
      const request = createToolPermissionRequest({
        toolUseId: hookInput.tool_use_id,
        toolName: hookInput.tool_name,
        input: hookInput.tool_input as Record<string, unknown>,
        description: approval.reason,
        approval,
      });
      const decision = await requestPolicyPermission(commandPolicy, {
        bridge: { ...req.bridge, admissionSafety: safety },
        request,
        permission: permissionOptions,
        shellToolName: "Bash",
        signal: req.signal,
      });
      if (decision.behavior !== "allow") {
        observe(
          outwardPlan,
          hookInput.tool_name,
          hookInput.tool_input,
          hookInput.tool_use_id,
          decision,
        );
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: decision.message ?? "Denied by the user.",
          },
        };
      }
      if (decision.updatedInput !== undefined) {
        // The host approved an EDITED call. The edit is put back through the
        // shared policy first: one that needs a confirmation this card did not
        // show is refused whole, so an approval cannot redirect the call it
        // confirmed.
        const refusal = recheckEdit(
          hookInput.tool_name,
          hookInput.tool_input,
          decision.updatedInput,
          hookInput.tool_use_id,
        );
        if (refusal) {
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: refusal,
            },
          };
        }
        edited = decision.updatedInput;
      }
    }

    const finalInput = edited ?? hookInput.tool_input;
    // The Google note rule (#5126), on the input that will run and before
    // the lock: a write that would put a copied mail into the brain waits for
    // the owner's card, and what never enters a note is refused. Every
    // native writer and the shell pass here whatever admitted them.
    const note = await googleNoteRule({
      toolUseId: hookInput.tool_use_id,
      toolName: hookInput.tool_name,
      input: finalInput,
    });
    if (note) {
      observe(outwardPlan, hookInput.tool_name, finalInput, hookInput.tool_use_id, "refused");
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: note,
        },
      };
    }
    // Only a card this hook actually showed answers canUseTool's: a policy
    // allowance is re-evaluated there, against taint recorded meanwhile (G6).

    // The input that will execute decides the key, as in canUseTool.
    const acquired = await turnLock.acquireForTool(
      hookInput.tool_use_id,
      lockKeyForTool(hookInput.tool_name, edited ?? hookInput.tool_input, brainPath),
    );
    if (!acquired.ok) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: acquired.reason,
        },
      };
    }
    const stale = await nativeRefusal(hookInput.tool_name, edited ?? hookInput.tool_input);
    if (stale) {
      turnLock.releaseForTool(hookInput.tool_use_id);
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: stale,
        },
      };
    }
    try {
      await req.bridge.inputSafety?.begin(
        hookInput.tool_use_id,
        hookInput.tool_name,
        (edited ?? hookInput.tool_input) as Record<string, unknown>,
        hookInput.cwd ? { cwd: hookInput.cwd } : undefined,
      );
    } catch (error) {
      turnLock.releaseForTool(hookInput.tool_use_id);
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            error instanceof Error ? error.message : "Safety recording unavailable",
        },
      };
    }
    if (req.bridge.awaitIndex) {
      try {
        await req.bridge.awaitIndex(hookInput.tool_name, finalInput as Record<string, unknown>);
      } catch (error) {
        turnLock.releaseForTool(hookInput.tool_use_id);
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: String(error),
          },
        };
      }
    }
    for (const pending of safety?.pendingRecording?.(snapshot, req.signal) ?? []) await pending;
    const finalPlan = outward(hookInput.tool_name, finalInput, safety);

    const approved = outwardPlan.needsApproval && approval?.kind === "command";
    const refusal = commitOutwardPlan(finalPlan, {
      bridge: req.bridge,
      safety,
      before: snapshot,
      approved,
      signal: req.signal,
    });
    observe(
      finalPlan,
      hookInput.tool_name,
      finalInput,
      hookInput.tool_use_id,
      refusal ? "refused" : { behavior: "allow" },
    );
    if (refusal) {
      turnLock.releaseForTool(hookInput.tool_use_id);
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: refusal,
        },
      };
    }
    if (approved)
      shownOutward.set(hookInput.tool_use_id, {
        tool: hookInput.tool_name,
        input: JSON.stringify(finalInput),
        safety,
        snapshot,
      });
    if (approved || finalPlan.rules.some(Boolean)) {
      outwardAdmissions.set(hookInput.tool_use_id, {
        toolName: hookInput.tool_name,
        input: JSON.stringify(finalInput),
        kind: approved ? "per-use" : "standing",
      });
    }

    if (edited !== undefined) {
      // Applied by returning `updatedInput` with NO permissionDecision. A
      // PreToolUse hook's rewrite takes effect without one — measured for #124
      // and #145, and re-measured against MEASURED_RUNTIME by
      // scripts/measure/measure-claude-runtime.ts — so the edit gains no `allow`, and a tool the
      // turn's allowlist left out still goes on to canUseTool, which is then
      // consulted with the edited input. Do not add a decision here: an
      // `allow` skips canUseTool and would re-admit such a tool.
      return {
        continue: true,
        hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: edited },
      };
    }
    return { continue: true };
  };
}

/** The Agent and RTK input rewrites, restricted so a rewrite cannot re-admit what the gates refused. */
function createRewriteHooks(ctx: PermissionContext, options: PermissionWiringOptions) {
  const {
    req,
    enforced,
    allowed,
    withheld,
    outward,
    commandPolicy,
    commandAllowed,
    confirmPatterns,
    recheckEdit,
  } = ctx;
  // Runtime hooks see the original input in parallel. A completed receipt may
  // contain the foreground/RTK rewrite, so restrict that final form too: a
  // rewrite's auto-allow must not re-admit an already completed effect.
  const restrictRewrite =
    (hook: HookCallback, toolName: string): HookCallback =>
    async (...args) => {
      const safety =
        args[0].hook_event_name === "PreToolUse"
          ? toolAdmissionSafety(req.bridge, args[0].tool_use_id, toolName)
          : req.bridge.admissionSafety;
      const snapshot = readAdmissionSafety(safety);
      const output = await hook(...args);
      for (const pending of safety?.pendingRecording?.(snapshot, req.signal) ?? []) await pending;
      const admissionRefusal = safetyAdmissionRefusal(safety, snapshot);

      if (admissionRefusal)
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: admissionRefusal,
          },
        };
      if (req.signal.aborted)
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "Turn cancelled during input rewrite.",
          },
        };
      if (
        "hookSpecificOutput" in output &&
        output.hookSpecificOutput?.hookEventName === "PreToolUse" &&
        output.hookSpecificOutput.updatedInput !== undefined &&
        isCompletedAutonomousToolCall(
          req.autonomous,
          toolName,
          output.hookSpecificOutput.updatedInput,
        )
      ) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "The rewritten call already completed before yielding; no replay.",
          },
        };
      }
      if (
        "hookSpecificOutput" in output &&
        output.hookSpecificOutput?.hookEventName === "PreToolUse" &&
        output.hookSpecificOutput.updatedInput !== undefined &&
        args[0].hook_event_name === "PreToolUse"
      ) {
        const refusal = recheckEdit(
          toolName,
          args[0].tool_input,
          output.hookSpecificOutput.updatedInput,
          args[0].tool_use_id,
        );
        if (refusal)
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: refusal,
            },
          };
        // The Google note rule (#5126 review F2): the rewrite is what runs, so it is checked as the original was.
        const note = await ctx.googleNoteRule({
          toolUseId: args[0].tool_use_id,
          toolName,
          input: output.hookSpecificOutput.updatedInput,
        });
        if (note)
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: note,
            },
          };
        try {
          await req.bridge.inputSafety?.begin(
            args[0].tool_use_id,
            toolName,
            output.hookSpecificOutput.updatedInput as Record<string, unknown>,
            args[0].cwd ? { cwd: args[0].cwd } : undefined,
          );
        } catch (error) {
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason:
                error instanceof Error ? error.message : "Safety recording unavailable",
            },
          };
        }
        // Recording the rewritten input is another wait. Recompute its standing
        // authority afterwards; parallel hooks only checked the original input.
        for (const pending of safety?.pendingRecording?.(snapshot, req.signal) ?? []) await pending;
        const finalPlan = outward(toolName, output.hookSpecificOutput.updatedInput, safety);
        const finalRefusal = commitOutwardPlan(finalPlan, {
          bridge: req.bridge,
          safety,
          before: snapshot,
          approved: false,
          signal: req.signal,
        });

        if (finalRefusal)
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: finalRefusal,
            },
          };
        if (finalPlan.rules.some(Boolean)) {
          ctx.outwardAdmissions.set(args[0].tool_use_id, {
            toolName,
            input: JSON.stringify(output.hookSpecificOutput.updatedInput),
            kind: "standing",
          });
        }
      }
      return output;
    };
  const agentHook = restrictRewrite(
    createAgentHook({
      mayGrant: !outsideEnforcedAllowlist(enforced, allowed, "Agent"),
      onGrantWithheld: withheld,
    }),
    "Agent",
  );
  const rtkHook = restrictRewrite(
    createRtkHook(options.childEnv, {
      rewriteCommand: options.rewriteRtk,
      mayGrant: !outsideEnforcedAllowlist(enforced, allowed, "Bash"),
      onGrantWithheld: withheld,
      // A confirmed command belongs to mutatingHook, which may apply an edit
      // of it; rtk proxying is opportunistic and gives way.
      leaveAlone: (input) =>
        ctx.hasOutwardActions("Bash", input) ||
        // Match without observing: mutatingHook owns the denial receipt.
        (typeof (input as { command?: unknown })?.command === "string" &&
          commandPolicy.deny.some((pattern) =>
            pattern.test((input as { command: string }).command),
          )) ||
        decideToolPermission({
          toolName: "Bash",
          shellToolName: "Bash",
          input,
          allowedTools: commandAllowed,
          confirmPatterns,
        })?.kind === "command",
    }),
    "Bash",
  );
  return { agentHook, rtkHook };
}

export function createPermissionWiring(
  options: PermissionWiringOptions,
): Pick<Options, "canUseTool" | "hooks"> {
  const { req, turnLock } = options;
  const { nativeRefusal, beginNativeRead, finishNativeFile } = createNativeFileGuards(options);
  const ctx = createPermissionContext(options, nativeRefusal);
  const { enforced, outward } = ctx;
  const enforcementHook = enforcementHookFor(ctx);
  // Every deny this backend returns refuses the call's id at the collector,
  // so no later admission or allow under it succeeds. It is the backend's own
  // denial, before the call could run, so it discharges the call's result
  // obligation when nothing else under the id could have run: the id's only
  // admission, never allowed. The runtime admits two calls under one id, and
  // runs a bare `allowedTools` entry or a rewrite hook's allow without asking,
  // so a deny of a second admission proves nothing about the first (#3812).
  const refuse = async (toolUseId: string | undefined, toolName?: string, admission?: number) => {
    if (!toolUseId) return;
    // A refused shell admission never runs: its Network card window closes without a note (#5710).
    // Without the admission's own number, the refusal is of the latest one the runtime made.
    if (toolName === "Bash")
      req.bridge.shellNetwork?.discard(
        toolUseId,
        admission ?? admissions.get(JSON.stringify([toolName, toolUseId])),
      );
    await req.bridge.inputSafety?.refused?.(toolUseId, true).catch(() => {});
  };
  // The runtime dispatches every PreToolUse hook whose matcher takes the
  // call's tool name, once per call it admits, under that call's id. So for
  // one tool name the same hooks run on every admission. Each hook counts its
  // own invocations per (tool name, id), and the highest count is how many
  // calls the runtime admitted under that id for that tool: whichever hook of
  // a later admission starts first reports it, before any of that
  // admission's waits, decisions or begin(). Keyed by id alone, a call under
  // a reused id with another tool name would pass hooks that never saw the
  // id, and its denial could land before a shared hook counted it. Counting
  // begin() calls instead would be wrong both ways: one admission records its
  // input from several hooks, and a later admission can be denied before its
  // begin() (#3812).
  const admissions = new Map<string, number>();
  /** Which admission under `toolUseId`, for `toolName`, a hook counting in `seen` is about to take part in. */
  const nextAdmission = (toolUseId: string, toolName: string, seen: Map<string, number>) =>
    (seen.get(JSON.stringify([toolName, toolUseId])) ?? 0) + 1;
  const admit = (toolUseId: string, toolName: string, seen: Map<string, number>) => {
    const key = JSON.stringify([toolName, toolUseId]);
    const count = nextAdmission(toolUseId, toolName, seen);
    seen.set(key, count);
    if (count > (admissions.get(key) ?? 0)) {
      admissions.set(key, count);
      req.bridge.inputSafety?.admitting?.(toolUseId, toolName);
    }
  };
  const decideToolUse = canUseToolFor(ctx);
  // The callback's allow is the runtime's last gate: the call runs. The
  // collector checks and notes it first, so no later deny under the id
  // proves the call never ran; one it can no longer let run is denied
  // instead.
  const callbackAdmissions = new Map<string, number>();
  const canUseTool: typeof decideToolUse = async (toolName, input, opts) => {
    const done = req.bridge.inputSafety?.trackHook?.(opts.toolUseID);
    try {
      admit(opts.toolUseID, toolName, callbackAdmissions);
      const signal = opts.signal ? AbortSignal.any([req.signal, opts.signal]) : req.signal;
      const cached = ctx.shownOutward.get(opts.toolUseID);
      const shown = cached?.tool === toolName && cached.input === JSON.stringify(input);
      const safety = shown
        ? cached.safety
        : toolAdmissionSafety(req.bridge, opts.toolUseID, toolName);
      let before = shown ? cached.snapshot : readAdmissionSafety(safety);
      if (shown) {
        // Only pending sibling recordings awaited here may settle under O2; an
        // occurrence that already committed before canUseTool began is an
        // independent non-awaited revision and must invalidate the cached card.
        for (const pending of safety?.pendingRecording?.(before, signal) ?? []) await pending;
        if (signal.aborted) throw new Error("Turn cancelled before tool admission.");
        const stale = outwardAdmissionRefusal(safety, before);
        if (stale) throw new Error(stale);
      } else {
        let waited = false;
        for (const pending of safety?.pendingRecording?.(before, signal) ?? []) {
          waited = true;
          await pending;
        }
        if (signal.aborted) throw new Error("Turn cancelled before tool admission.");
        if (waited || (before && !before.recordingAvailable)) {
          const refusal = safetyAdmissionRefusal(safety, before);
          if (refusal) throw new Error(refusal);
          before = readAdmissionSafety(safety);
        }
      }
      const result = await decideToolUse(toolName, input, opts);
      if (result?.behavior === "deny") {
        turnLock.releaseForTool(opts.toolUseID);
        reportSafetyRefusal(req.bridge, opts.toolUseID, result.message);
        await refuse(opts.toolUseID, toolName);
        return result;
      }
      if (result?.behavior === "allow") {
        const effective = result.updatedInput ?? input;
        const admission = ctx.outwardAdmissions.get(opts.toolUseID);
        const standingAdmitted =
          admission?.kind === "standing" &&
          admission.toolName === toolName &&
          admission.input === JSON.stringify(effective);
        ctx.outwardAdmissions.delete(opts.toolUseID);
        const validate = () => {
          req.signal.throwIfAborted();
          opts.signal?.throwIfAborted();
          return (
            safetyAdmissionRefusal(safety, before) ??
            (standingAdmitted
              ? commitOutwardPlan(outward(toolName, effective), {
                  bridge: req.bridge,
                  safety,
                  before,
                  approved: false,
                  signal,
                })
              : ctx.hasOutwardActions(toolName, effective)
                ? outwardAdmissionRefusal(safety, before)
                : null)
          );
        };
        await admitToolDispatch({
          inputSafety: req.bridge.inputSafety,
          toolUseId: opts.toolUseID,
          validate,
          pending: () => safety?.pendingRecording?.(before, signal) ?? [],
          dispatchesNow: true,
        });
      }
      return result;
    } catch (error) {
      turnLock.releaseForTool(opts.toolUseID);
      reportSafetyRefusal(
        req.bridge,
        opts.toolUseID,
        error instanceof Error ? error.message : null,
      );
      await refuse(opts.toolUseID, toolName);
      try {
        ctx.observe(outward(toolName, input), toolName, input, opts.toolUseID, "refused");
      } catch {
        /* Unavailable diagnostics cannot turn a deny into a rejected hook. */
      }
      return {
        behavior: "deny",
        message: error instanceof Error ? error.message : "Host tool admission is unavailable.",
      };
    } finally {
      done?.();
    }
  };
  const mutatingHook = mutatingHookFor(ctx);
  const { agentHook, rtkHook } = createRewriteHooks(ctx, options);
  // The reason of the first deny this backend gave each admission of a call
  // (#6028). The runtime keeps the reason of the LAST deny it receives for a
  // call (the note next to `MEASURED_RUNTIME`, `measured-runtime.ts`, names
  // the test that pins it), and the first deny refuses the call at the
  // collector, which takes the call's own admission view out of recording: a
  // sibling hook finishing after it would read that refusal as a safety
  // change and answer the stale-admission text, hiding why the call was
  // refused. Only that misdiagnosis is replaced: a later stale-admission deny
  // of an already refused admission carries the first deny's reason. Any
  // other deny keeps its own reason, so which reason the runtime keeps never
  // depends on which hook finished first. Only the text changes; every deny
  // stays a deny.
  //
  // Kept per admission and only while it is open (#6055). The runtime decides
  // a call once every PreToolUse hook whose matcher takes its name has
  // returned, and runs no later hook for a call a PreToolUse hook denied (no
  // PostToolUse, PostToolUseFailure or PermissionDenied: observed on the
  // runtime `MEASURED_RUNTIME` names), so an admission's entry goes when the
  // last of those hooks returns. A later admission under a reused id is
  // another entry, so it never answers with an earlier call's reason. A hook
  // the runtime abandons counts as returned when it is abandoned (#6077): the
  // SDK aborts each in-flight hook's own signal when the runtime cancels it
  // and when the turn's query ends, so an admission whose other hooks never
  // return holds nothing once the turn is over, and a late return of such a
  // hook keeps nothing.
  const firstDenials = options.firstDenials ?? new Map<string, FirstDenial>();
  /** Admissions whose refusal was reported, for the turn (#5711). */
  const reportedAdmissions = new Set<string>();
  // Claude runs matching hooks in parallel. Every hook, including a read
  // observation or rewrite that finishes last, must fence its own final wait.
  // Outward gates still recompute standing/per-use authority in their bodies.
  const fence: (hook: HookCallback) => HookCallback = (hook) => {
    const seen = new Map<string, number>();
    return async (...args) => {
      const call = args[0].hook_event_name === "PreToolUse" ? args[0] : undefined;
      // A shell call's Network card window opens at its PreToolUse (#5710): every hook of one
      // admission opens the same one, and a second admission of the id is another call.
      const ordinal = call ? nextAdmission(call.tool_use_id, call.tool_name, seen) : undefined;
      if (call?.tool_name === "Bash") req.bridge.shellNetwork?.begin(call.tool_use_id, ordinal);
      const done = call ? req.bridge.inputSafety?.trackHook?.(call.tool_use_id) : undefined;
      // The admission of the call this run of the hook belongs to (#6055).
      const admission = call
        ? JSON.stringify([call.tool_name, call.tool_use_id, ordinal])
        : undefined;
      // This run's part in its admission's entry ends once: when it returns, or when the runtime abandons it.
      let counted = false;
      const settle = () => {
        if (!call || !admission || counted) return;
        counted = true;
        const held = firstDenials.get(admission) ?? { returned: 0 };
        held.returned++;
        if (held.returned >= preToolUseHooks(call.tool_name)) firstDenials.delete(admission);
        else firstDenials.set(admission, held);
      };
      const abandoned = call ? args[2].signal : undefined;
      if (abandoned?.aborted) settle();
      else abandoned?.addEventListener("abort", settle, { once: true });
      try {
        if (call) admit(call.tool_use_id, call.tool_name, seen);
        let output = await fenced(hook, args);
        if (
          call &&
          admission &&
          "hookSpecificOutput" in output &&
          output.hookSpecificOutput?.hookEventName === "PreToolUse" &&
          output.hookSpecificOutput.permissionDecision === "deny"
        ) {
          const held = firstDenials.get(admission) ?? { returned: 0 };
          // An abandoned run's late deny starts no entry: nothing would ever release it.
          if (!counted) firstDenials.set(admission, held);
          if (held.reason === undefined) {
            held.reason = output.hookSpecificOutput.permissionDecisionReason ?? "Blocked by hook";
            // Once per admission, for its first deny (#5711). The entry above goes when the
            // runtime abandons the admission's hooks, so the report is kept apart.
            if (!reportedAdmissions.has(admission)) {
              reportedAdmissions.add(admission);
              reportSafetyRefusal(req.bridge, call.tool_use_id, held.reason);
            }
          } else if (
            safetyAdmissionRefusalCause(output.hookSpecificOutput.permissionDecisionReason) !== null
          )
            output = {
              ...output,
              hookSpecificOutput: {
                ...output.hookSpecificOutput,
                permissionDecisionReason: held.reason,
              },
            };
          await refuse(call.tool_use_id, call.tool_name, ordinal);
        }
        return output;
      } finally {
        done?.();
        abandoned?.removeEventListener("abort", settle);
        settle();
      }
    };
  };
  async function fenced(
    hook: HookCallback,
    args: Parameters<HookCallback>,
  ): Promise<Awaited<ReturnType<HookCallback>>> {
    let safety: AdmissionSafety | undefined;
    let snapshot: AdmissionSafetySnapshot | undefined;
    let output: Awaited<ReturnType<HookCallback>>;
    try {
      safety =
        args[0].hook_event_name === "PreToolUse"
          ? toolAdmissionSafety(req.bridge, args[0].tool_use_id, args[0].tool_name)
          : req.bridge.admissionSafety;
      const signal = AbortSignal.any([req.signal, args[2].signal]);
      snapshot = readAdmissionSafety(safety);
      let waited = false;
      for (const pending of safety?.pendingRecording?.(snapshot, signal) ?? []) {
        waited = true;
        await pending;
      }
      if (waited || (snapshot && !snapshot.recordingAvailable)) {
        const refusal = safetyAdmissionRefusal(safety, snapshot);
        if (refusal || signal.aborted)
          throw new Error(refusal ?? "Turn cancelled before tool admission.");
        snapshot = readAdmissionSafety(safety);
      }

      output = await hook(...args);
      for (const pending of safety?.pendingRecording?.(snapshot, signal) ?? []) {
        await pending;
      }
      const alreadyDenied =
        "hookSpecificOutput" in output &&
        output.hookSpecificOutput?.hookEventName === "PreToolUse" &&
        output.hookSpecificOutput.permissionDecision === "deny";
      const outwardInput =
        "hookSpecificOutput" in output && output.hookSpecificOutput?.hookEventName === "PreToolUse"
          ? output.hookSpecificOutput.updatedInput
          : undefined;
      const effectiveInput =
        args[0].hook_event_name === "PreToolUse" ? (outwardInput ?? args[0].tool_input) : undefined;
      let hasOutward: boolean | undefined;
      const isOutward = () =>
        (hasOutward ??=
          args[0].hook_event_name === "PreToolUse" &&
          ctx.hasOutwardActions(args[0].tool_name, effectiveInput));
      if (!alreadyDenied && args[0].hook_event_name === "PreToolUse") {
        const admission = ctx.outwardAdmissions.get(args[0].tool_use_id);
        if (admission?.kind === "standing" && admission.toolName === args[0].tool_name) {
          const standingPlan =
            admission.input === JSON.stringify(effectiveInput)
              ? outward(args[0].tool_name, effectiveInput)
              : ctx.outward(admission.toolName, JSON.parse(admission.input), safety);
          hasOutward = standingPlan.classification.actions.length > 0;
          const stale = commitOutwardPlan(standingPlan, {
            bridge: req.bridge,
            safety,
            before: snapshot,
            approved: false,
            signal,
          });
          if (stale) throw new Error(stale);
        } else {
          // A standing plan rereads the live root above. Other calls must also
          // fail closed if the root became unavailable while the hook ran.
          options.configurationRoot?.();
        }
      }
      const refusal =
        safetyAdmissionRefusal(safety, snapshot) ??
        (args[0].hook_event_name === "PreToolUse" &&
        (ctx.shownOutward.has(args[0].tool_use_id) ||
          ctx.outwardAdmissions.has(args[0].tool_use_id)) &&
        isOutward()
          ? outwardAdmissionRefusal(safety, snapshot)
          : null) ??
        (req.signal.aborted || args[2].signal.aborted
          ? "Turn cancelled before tool admission."
          : null);
      if (refusal) {
        if (args[0].hook_event_name === "PreToolUse") turnLock.releaseForTool(args[0].tool_use_id);
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: refusal,
          },
        };
      }
      return output;
    } catch (error) {
      if (args[0].hook_event_name === "PreToolUse") turnLock.releaseForTool(args[0].tool_use_id);
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            error instanceof Error ? error.message : "Host tool admission is unavailable.",
        },
      };
    }
  }
  const safetyResult: HookCallback = async (input) => {
    // The Network cards this shell call raised while it ran, whether it succeeded or not (#5710).
    // Its window closes here, at its result, before any wait can let a later card in.
    const network =
      (input.hook_event_name === "PostToolUse" || input.hook_event_name === "PostToolUseFailure") &&
      input.tool_name === "Bash"
        ? (req.bridge.shellNetwork?.end(input.tool_use_id) ?? null)
        : null;
    if (
      (input.hook_event_name === "PostToolUse" || input.hook_event_name === "PostToolUseFailure") &&
      req.bridge.inputSafety
    ) {
      const response = input.hook_event_name === "PostToolUse" ? input.tool_response : input.error;
      const parts =
        response &&
        typeof response === "object" &&
        Array.isArray((response as { content?: unknown }).content)
          ? textParts((response as { content: unknown }).content)
          : undefined;
      // A failed web call can report an error after bytes have arrived. Its
      // failure hook has no delivery boundary for those bytes.
      const finalized =
        input.hook_event_name === "PostToolUse" ||
        (!input.is_interrupt && input.tool_name !== "WebFetch" && input.tool_name !== "WebSearch");
      try {
        await req.bridge.inputSafety.result(
          input.tool_use_id,
          input.tool_name,
          typeof response === "string" ? response : (JSON.stringify(response) ?? ""),
          finalized,
          parts,
          undefined,
          input.cwd ? { cwd: input.cwd } : undefined,
        );
      } catch {
        return {
          continue: false,
          stopReason: "Safety input recording failed; stop before another provider request.",
        };
      }
    }
    if (input.hook_event_name !== "PostToolUseFailure" && input.hook_event_name !== "PostToolUse")
      return { continue: true };
    const failure =
      input.hook_event_name === "PostToolUseFailure"
        ? input.error
        : (input.tool_response as {
            isError?: boolean;
            exitCode?: number;
            exit_code?: number;
          } | null);
    const succeeded =
      input.hook_event_name === "PostToolUse" &&
      !(
        failure &&
        typeof failure === "object" &&
        (failure.isError || failure.exitCode || failure.exit_code)
      );
    const workspace = succeeded
      ? null
      : workspaceWriteRefusal(
          req.workerSandbox,
          input.tool_name,
          input.tool_input,
          input.cwd,
          failure,
        );
    const note = [workspace, network].filter(Boolean).join("\n\n");
    return note
      ? {
          continue: true,
          hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: note },
        }
      : { continue: true };
  };

  const preToolUse: { matcher?: string; hooks: HookCallback[] }[] = [
    // First, and over every tool (no matcher): nothing the runtime would
    // otherwise wave through gets to skip the decision, including a
    // subagent's own tool calls, which surface here under their own names.
    // First rather than last because that is the order the merge was
    // measured in. Note that tests index this array positionally, so a
    // test for an enforced turn must match on the matcher, not the index.
    ...(enforced ? [{ hooks: [fence(enforcementHook)] }] : []),
    { matcher: MUTATING_TOOL_MATCHER, hooks: [fence(mutatingHook)] },
    { matcher: "^Agent$", hooks: [fence(agentHook)] },
    { matcher: "^Bash$", hooks: [fence(rtkHook)] },
    ...(!req.autonomous ? [{ matcher: "^Read$", hooks: [fence(beginNativeRead)] }] : []),
    ...(!enforced && (!req.autonomous || req.bridge.inputSafety)
      ? [{ hooks: [fence(enforcementHook)] }]
      : []),
    // Over every tool, last: a question of this turn deferred its answer (#5691).
    ...(options.askDeferralGuard ? [{ hooks: [fence(options.askDeferralGuard)] }] : []),
  ];
  const matchers = preToolUse.map((group) => ({
    takes: group.matcher === undefined ? null : new RegExp(group.matcher),
    hooks: group.hooks.length,
  }));
  /** How many PreToolUse hooks the runtime runs for one admission of `toolName`: each whose matcher takes it. */
  const preToolUseHooks = (toolName: string) =>
    matchers.reduce(
      (count, group) =>
        count + (group.takes === null || group.takes.test(toolName) ? group.hooks : 0),
      0,
    );
  /** The native file observation's matcher, over every native writer (#6064). */
  const nativeFiles = `^(Read|${NATIVE_WRITE_TOOLS.join("|")})$`;

  return {
    canUseTool,
    hooks: {
      PreToolUse: preToolUse,
      ...(!req.autonomous ||
      req.bridge.inputSafety ||
      (req.autonomous.allowedTools.length > 0 &&
        req.workerSandbox?.areas.some(
          (area) => area.name === "workspaces" && !area.mount.writable && !area.mount.missing,
        ))
        ? {
            PostToolUse: [
              ...(!req.autonomous ? [{ matcher: nativeFiles, hooks: [finishNativeFile] }] : []),
              { hooks: [safetyResult] },
            ],
            PostToolUseFailure: [
              ...(!req.autonomous ? [{ matcher: nativeFiles, hooks: [finishNativeFile] }] : []),
              { hooks: [safetyResult] },
            ],
          }
        : {}),
      PermissionDenied: [
        {
          // A deny decided outside canUseTool (settings deny rules, other
          // hooks) must still free a lock the PreToolUse hook took; our own
          // canUseTool deny releases up front.
          hooks: [
            async (hookInput, toolUseID) => {
              if (toolUseID) {
                turnLock.releaseForTool(toolUseID);
                // Only a shell call has a Network card window, and the denial is of its latest admission.
                if ((hookInput as { tool_name?: unknown }).tool_name === "Bash")
                  req.bridge.shellNetwork?.discard(
                    toolUseID,
                    admissions.get(JSON.stringify(["Bash", toolUseID])),
                  );
              }
              return { continue: true };
            },
          ],
        },
      ],
    },
  };
}

/** A deny composes with parallel RTK rewrites, allowlists and approval edits. */
function backgroundBashRefusal(toolName: string, input: unknown): string | null {
  // A query's worker dies at turn end. Rewriting in another parallel hook
  // could overwrite a command edit or itself be overwritten by RTK.
  return toolName === "Bash" &&
    (input as { run_in_background?: unknown } | null)?.run_in_background === true
    ? "Background shell tasks cannot survive this turn's worker teardown. Re-run this Bash call with run_in_background: false and collect its result within the turn."
    : null;
}

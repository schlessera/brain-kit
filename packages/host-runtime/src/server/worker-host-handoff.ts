/**
 * Private, single-turn worker-host qualification handoff (#4398, maintainer
 * ruling O1).
 *
 * Admitting `ui-server` runs one fresh real probe for a turn and mints an
 * opaque handle stored only in a module-private `WeakMap`. Claude's default
 * turn-runner check may consume that handle at most once when canonical brain
 * identity, turn identity, mode, identity helper/configuration, worker limits
 * configuration and every applicable probe option provably match.
 *
 * Launch probes (`worker-spawn.ts`) never consume a handoff: they always run
 * afresh with the worker's own restricted, state, temp and profile allowances.
 * Standalone, mismatched, absent, expired, aborted, invalidated or next-turn
 * callers qualify afresh. No unscoped success flag is accepted.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import type { WorkerHostQualificationHandoff } from "@schlessera/brain-ui-sdk/internal";
import { workerIdentityHelperInput, workerLimitsSpec } from "@schlessera/brain-ui-sdk/internal/env";
import { workerIdentityHelper } from "./worker-identity.js";
import {
  requireWorkerHostAsync,
  verifiedWorkerIdentity,
  workerHostBoundary,
  WorkerHostError,
  type WorkerHostProbe,
  type WorkerHostProbeOptions,
} from "./worker-launcher.js";

/** Maximum age of a single-turn qualification handoff between admission and turn-runner. */
export const WORKER_HOST_QUALIFICATION_TTL_MS = 30_000;

interface DirectoryIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

interface HelperFileStat {
  readonly exists: boolean;
  readonly dev?: bigint;
  readonly ino?: bigint;
  readonly mode?: number;
  readonly uid?: number;
  readonly gid?: number;
  readonly size?: bigint;
  readonly mtimeMs?: number;
}

interface HelperIdentity {
  readonly rawEnv: string | undefined;
  readonly resolved: string | undefined;
  readonly stat: HelperFileStat | undefined;
}

interface ProbeContextSnapshot {
  readonly brain: DirectoryIdentity;
  readonly restricted: boolean;
  readonly profile: "governed" | "strict" | undefined;
  readonly stateBytes: number | undefined;
  readonly turnTempBytes: number | undefined;
  readonly identitySentinelDirectory: DirectoryIdentity | undefined;
  readonly helper: HelperIdentity;
  readonly limitsSpec: string | undefined;
  readonly uid: number | undefined;
  readonly euid: number | undefined;
}

interface QualificationRecord {
  readonly turnId: string;
  readonly brainPath: string;
  readonly probeOptions: Readonly<WorkerHostProbeOptions>;
  readonly snapshot: ProbeContextSnapshot;
  readonly probe: Readonly<Extract<WorkerHostProbe, { ok: true }>>;
  readonly verifiedIdentityAtIssue: { identity: "separate_uid"; workerUid: number } | undefined;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly now: () => number;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: (() => void) | undefined;
  readonly reprobe:
    | ((launchOptions?: WorkerHostProbeOptions) => Promise<WorkerHostProbe>)
    | undefined;
  readonly recordFailure: ((probe: Extract<WorkerHostProbe, { ok: false }>) => void) | undefined;
  consumed: boolean;
  invalidated: boolean;
  launchReprobe?: Promise<WorkerHostProbe>;
}

/**
 * Private ownership table. Only handles minted by {@link qualifyWorkerHostForTurnAsync}
 * after a real probe passes ever enter this map, so forged plain objects or
 * unscoped boolean flags can never satisfy qualification.
 */
const records = new WeakMap<WorkerHostQualificationHandoff, QualificationRecord>();

function captureDirectoryIdentity(path: string): DirectoryIdentity | null {
  try {
    const canonical = realpathSync(path);
    const info = statSync(canonical, { bigint: true });
    if (!info.isDirectory()) return null;
    return { path: canonical, dev: info.dev, ino: info.ino };
  } catch {
    return null;
  }
}

function sameDirectoryIdentity(
  a: DirectoryIdentity | undefined,
  b: DirectoryIdentity | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (!a || !b) return false;
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

function captureHelperFileStat(resolved: string): HelperFileStat {
  try {
    const info = lstatSync(resolved, { bigint: true });
    return {
      exists: true,
      dev: info.dev,
      ino: info.ino,
      mode: Number(info.mode),
      uid: Number(info.uid),
      gid: Number(info.gid),
      size: info.size,
      mtimeMs: Number(info.mtimeMs),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    throw error;
  }
}

function captureHelperIdentity(): HelperIdentity | null {
  try {
    const rawEnv = workerIdentityHelperInput();
    const resolved = workerIdentityHelper();
    const stat = resolved === undefined ? undefined : captureHelperFileStat(resolved);
    return { rawEnv, resolved, stat };
  } catch {
    return null;
  }
}

function sameHelperIdentity(a: HelperIdentity, b: HelperIdentity): boolean {
  if (a.rawEnv !== b.rawEnv || a.resolved !== b.resolved) return false;
  if (a.stat === undefined && b.stat === undefined) return true;
  if (!a.stat || !b.stat) return false;
  if (a.stat.exists !== b.stat.exists) return false;
  if (!a.stat.exists) return true;
  return (
    a.stat.dev === b.stat.dev &&
    a.stat.ino === b.stat.ino &&
    a.stat.mode === b.stat.mode &&
    a.stat.uid === b.stat.uid &&
    a.stat.gid === b.stat.gid &&
    a.stat.size === b.stat.size &&
    a.stat.mtimeMs === b.stat.mtimeMs
  );
}

function captureContextSnapshot(
  brainPath: string,
  options: WorkerHostProbeOptions = {},
): ProbeContextSnapshot | null {
  const brain = captureDirectoryIdentity(brainPath);
  if (!brain) return null;
  const helper = captureHelperIdentity();
  if (!helper) return null;
  let identitySentinelDirectory: DirectoryIdentity | undefined;
  if (options.identitySentinelDirectory !== undefined) {
    const sentinel = captureDirectoryIdentity(options.identitySentinelDirectory);
    if (!sentinel) return null;
    identitySentinelDirectory = sentinel;
  }
  return {
    brain,
    restricted: Boolean(options.restricted),
    profile: options.profile,
    stateBytes: options.stateBytes,
    turnTempBytes: options.turnTempBytes,
    identitySentinelDirectory,
    helper,
    limitsSpec: workerLimitsSpec(),
    uid: process.getuid?.(),
    euid: process.geteuid?.(),
  };
}

function sameContextSnapshot(
  issued: ProbeContextSnapshot,
  current: ProbeContextSnapshot,
  allowOutsideSentinelDirectory: boolean,
): boolean {
  if (!sameDirectoryIdentity(issued.brain, current.brain)) return false;
  if (issued.restricted !== current.restricted) return false;
  if (issued.profile !== current.profile) return false;
  if (issued.stateBytes !== current.stateBytes) return false;
  if (issued.turnTempBytes !== current.turnTempBytes) return false;
  if (!sameHelperIdentity(issued.helper, current.helper)) return false;
  if (issued.limitsSpec !== current.limitsSpec) return false;
  if (issued.uid !== current.uid || issued.euid !== current.euid) return false;
  if (sameDirectoryIdentity(issued.identitySentinelDirectory, current.identitySentinelDirectory)) {
    return true;
  }
  // Hosted admission places the separate-UID sentinel in a validated outside-brain
  // server-state directory so concurrent Btrfs snapshots never capture it. Claude's
  // default turn-runner check leaves `identitySentinelDirectory` unset; accept that
  // stricter outside-brain placement only when the helper is active, the sentinel
  // directory is still the exact same live outside-brain directory, and the caller
  // explicitly opted into default sentinel placement.
  if (
    allowOutsideSentinelDirectory &&
    issued.identitySentinelDirectory !== undefined &&
    current.identitySentinelDirectory === undefined &&
    issued.helper.resolved !== undefined
  ) {
    const liveSentinel = captureDirectoryIdentity(issued.identitySentinelDirectory.path);
    return (
      liveSentinel !== null &&
      sameDirectoryIdentity(issued.identitySentinelDirectory, liveSentinel) &&
      !isWithin(current.brain.path, liveSentinel.path, { trailingSeparator: "boundary" })
    );
  }
  return false;
}

function refusalFromError(error: unknown): Extract<WorkerHostProbe, { ok: false }> {
  return {
    ok: false,
    requirement:
      error instanceof WorkerHostError
        ? error.requirement
        : error instanceof Error
          ? error.message
          : String(error),
  };
}

function currentVerifiedIdentity(
  brainPath: string,
): { identity: "separate_uid"; workerUid: number } | undefined {
  try {
    return verifiedWorkerIdentity(brainPath);
  } catch {
    return undefined;
  }
}

export interface WorkerHostQualificationIssueOptions {
  /** Turn identity bound to this single-turn handoff; must be non-empty. */
  turnId: string;
  /** Exact probe options passed to {@link requireWorkerHostAsync}. */
  probeOptions?: WorkerHostProbeOptions;
  /** Turn cancellation signal; aborting it immediately invalidates the handoff. */
  signal?: AbortSignal;
  /** Maximum lifetime in ms before the handoff expires (default 30s). */
  ttlMs?: number;
  /** Monotonic/wall clock for expiry checks (default `Date.now`). */
  now?: () => number;
  /** Optional host re-probe callback invoked on launch failure to run and record an immediate real re-probe. */
  reprobe?: (launchOptions?: WorkerHostProbeOptions) => Promise<WorkerHostProbe>;
  /** Optional host failure recorder invoked when a launch probe itself fails. */
  recordFailure?: (probe: Extract<WorkerHostProbe, { ok: false }>) => void;
}

export interface WorkerHostTurnQualificationResult {
  readonly probe: Extract<WorkerHostProbe, { ok: true }>;
  /** Present only when the turn's live context was canonically established and stable across the probe. */
  readonly handoff: WorkerHostQualificationHandoff | undefined;
}

/**
 * Runs a real host probe for one turn and, on success, mints a private,
 * single-use, turn-bound handoff handle. A failed probe throws with its
 * original `WorkerHostError` and mints nothing.
 */
export async function qualifyWorkerHostForTurnAsync(
  brainPath: string,
  options: WorkerHostQualificationIssueOptions,
): Promise<WorkerHostTurnQualificationResult> {
  const probeOptions: WorkerHostProbeOptions = options.probeOptions
    ? { ...options.probeOptions }
    : {};
  const before =
    typeof options.turnId === "string" && options.turnId.length > 0
      ? captureContextSnapshot(brainPath, probeOptions)
      : null;
  const probe = await requireWorkerHostAsync(brainPath, probeOptions);
  const after = before ? captureContextSnapshot(brainPath, probeOptions) : null;
  const ttlMs = options.ttlMs ?? WORKER_HOST_QUALIFICATION_TTL_MS;
  const now = options.now ?? Date.now;
  const issuedAt = now();
  if (
    !before ||
    !after ||
    !sameContextSnapshot(before, after, false) ||
    options.signal?.aborted ||
    !Number.isFinite(ttlMs) ||
    ttlMs <= 0 ||
    !Number.isFinite(issuedAt)
  ) {
    return { probe, handoff: undefined };
  }
  const verifiedIdentityAtIssue = after.helper.resolved
    ? currentVerifiedIdentity(after.brain.path)
    : undefined;
  const handoff: WorkerHostQualificationHandoff = Object.freeze({
    invalidate() {
      invalidateWorkerHostQualification(handoff);
    },
  });
  const onAbort = options.signal
    ? () => {
        invalidateWorkerHostQualification(handoff);
      }
    : undefined;
  const record: QualificationRecord = {
    turnId: options.turnId,
    brainPath: after.brain.path,
    probeOptions: Object.freeze({ ...probeOptions }),
    snapshot: after,
    probe: Object.freeze({ ...probe }),
    verifiedIdentityAtIssue,
    issuedAt,
    expiresAt: issuedAt + ttlMs,
    now,
    signal: options.signal,
    onAbort,
    reprobe: options.reprobe,
    recordFailure: options.recordFailure,
    consumed: false,
    invalidated: false,
  };
  records.set(handoff, record);
  if (options.signal && onAbort) {
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) invalidateWorkerHostQualification(handoff);
  }
  return { probe, handoff };
}

export interface WorkerHostQualificationConsumeExpectation {
  brainPath: string;
  turnId: string | undefined;
  probeOptions?: WorkerHostProbeOptions;
  signal?: AbortSignal;
  /**
   * When true and `probeOptions.identitySentinelDirectory` is omitted, allows
   * an admission handoff whose separate-UID sentinel was placed in a validated,
   * still-unchanged outside-brain directory.
   */
  allowOutsideSentinelDirectory?: boolean;
}

/**
 * Validates and consumes a private single-turn qualification handoff at most
 * once. Returns a shallow copy of the passing probe result only when every
 * bound dimension provably matches; otherwise returns `undefined` so the caller
 * qualifies afresh.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export function consumeWorkerHostQualification(
  handoff: WorkerHostQualificationHandoff | undefined,
  expected: WorkerHostQualificationConsumeExpectation,
): Extract<WorkerHostProbe, { ok: true }> | undefined {
  if (!handoff) return undefined;
  const record = records.get(handoff);
  if (!record || record.invalidated || record.consumed) return undefined;
  if (record.signal?.aborted || expected.signal?.aborted) {
    invalidateWorkerHostQualification(handoff);
    return undefined;
  }
  const currentTime = record.now();
  if (
    !Number.isFinite(currentTime) ||
    currentTime < record.issuedAt ||
    currentTime >= record.expiresAt
  ) {
    invalidateWorkerHostQualification(handoff);
    return undefined;
  }
  if (!expected.turnId || expected.turnId !== record.turnId) return undefined;
  const current = captureContextSnapshot(expected.brainPath, expected.probeOptions);
  if (!current) return undefined;
  if (
    !sameContextSnapshot(record.snapshot, current, Boolean(expected.allowOutsideSentinelDirectory))
  ) {
    return undefined;
  }
  if (record.verifiedIdentityAtIssue) {
    const liveVerified = currentVerifiedIdentity(current.brain.path);
    if (
      !liveVerified ||
      liveVerified.identity !== record.verifiedIdentityAtIssue.identity ||
      liveVerified.workerUid !== record.verifiedIdentityAtIssue.workerUid
    ) {
      return undefined;
    }
  }
  record.consumed = true;
  return { ...record.probe };
}

/**
 * Permanently invalidates a handoff handle, removes any abort listener and
 * releases its private record so no qualification owner stays behind.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export function invalidateWorkerHostQualification(
  handoff: WorkerHostQualificationHandoff | undefined,
): void {
  if (!handoff) return;
  const record = records.get(handoff);
  if (!record) return;
  record.invalidated = true;
  if (record.signal && record.onAbort) {
    record.signal.removeEventListener("abort", record.onAbort);
  }
  records.delete(handoff);
}

/**
 * Records a launch-probe refusal on the turn's admitting host status and
 * invalidates the handoff so it cannot survive a failed launch probe.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export function recordWorkerHostLaunchProbeFailure(
  handoff: WorkerHostQualificationHandoff | undefined,
  error: unknown,
): void {
  if (!handoff) return;
  const record = records.get(handoff);
  if (!record) return;
  record.invalidated = true;
  if (record.signal && record.onAbort) {
    record.signal.removeEventListener("abort", record.onAbort);
  }
  try {
    record.recordFailure?.(refusalFromError(error));
  } catch {
    /* Status recording never masks the original launch-probe refusal. */
  }
  records.delete(handoff);
}

export interface WorkerHostLaunchFailureOptions {
  restricted?: boolean;
  stateBytes?: number;
  turnTempBytes?: number;
  profile?: "governed" | "strict";
  signal?: AbortSignal;
}

/**
 * Invalidates the turn's qualification handoff immediately upon a launch
 * failure and runs/records one immediate real re-probe (unless cancelled).
 * Never throws, so the original launch error keeps its exact cause and status.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export async function invalidateWorkerHostOnLaunchFailure(
  handoff: WorkerHostQualificationHandoff | undefined,
  options: WorkerHostLaunchFailureOptions = {},
): Promise<WorkerHostProbe | undefined> {
  if (!handoff) return undefined;
  const record = records.get(handoff);
  if (!record) return undefined;
  record.invalidated = true;
  if (record.signal && record.onAbort) {
    record.signal.removeEventListener("abort", record.onAbort);
  }
  if (options.signal?.aborted || record.signal?.aborted) {
    records.delete(handoff);
    return undefined;
  }
  if (record.launchReprobe) return record.launchReprobe;
  const reprobeOptions: WorkerHostProbeOptions = {
    restricted: options.restricted ?? record.probeOptions.restricted ?? false,
    ...(record.probeOptions.identitySentinelDirectory !== undefined
      ? { identitySentinelDirectory: record.probeOptions.identitySentinelDirectory }
      : {}),
    ...(options.stateBytes !== undefined ? { stateBytes: options.stateBytes } : {}),
    ...(options.turnTempBytes !== undefined ? { turnTempBytes: options.turnTempBytes } : {}),
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
  };
  const run = (async (): Promise<WorkerHostProbe> => {
    try {
      if (record.reprobe) return await record.reprobe(reprobeOptions);
      let result: WorkerHostProbe;
      try {
        result = await workerHostBoundary.probeAsync(record.brainPath, reprobeOptions);
      } catch (error) {
        result = refusalFromError(error);
      }
      if (!result.ok) {
        try {
          record.recordFailure?.(result);
        } catch {
          /* Status recording never masks the original launch failure. */
        }
      }
      return result;
    } catch (error) {
      return refusalFromError(error);
    } finally {
      records.delete(handoff);
    }
  })();
  record.launchReprobe = run;
  return run;
}

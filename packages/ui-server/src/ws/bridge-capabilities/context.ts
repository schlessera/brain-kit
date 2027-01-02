import type {
  AdmissionSafety,
  BackendBridge,
  BrainApplicationPolicy,
} from "@schlessera/brain-ui-sdk/server";
import type {
  BillingMode,
  PricingRoute,
  TurnFailure,
  TurnUsage,
} from "@schlessera/brain-ui-sdk/protocol";
import { visibleToolName } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { TurnGovernancePolicy } from "../../brain/governance-policy.js";
import type { TurnDataTree } from "../../brain/turn-data-tree.js";
import {
  createProviderMaskGuard,
  type ProviderMaskGuard,
} from "../../brain/provider-mask-refusal.js";
import {
  AUTHORITY_HOLD_WAIT_MS,
  EVIDENCE_HOLD_MS,
  waitForAuthority,
  waitWhile,
  type AuthorityHold,
} from "../../brain/authority-hold.js";
import { isTurnJournalIdle } from "../../brain/turn-journal.js";
import type { TurnRecorder } from "../../activity/recorder.js";
import type { RunningTurn } from "../turns.js";
import type { WsHost } from "../host.js";
import { hostActivityViewer } from "../activity-viewer.js";
import { createEffectiveSafety } from "../../governance/effective-safety.js";

/** What one turn's bridge is built from, besides its host and turn (#2516). */
/**
 * The turn's check for each model request that would carry its chat's history (#5547): `admit` may wait for the
 * owner's card, `holds` answers synchronously at dispatch. A reason refuses the request. A refusal at dispatch hands
 * `recorded` its audit line, which never rejects, for the caller that answers the refusal to wait for (#5612 item 22).
 * A refusal at `admit` waits for its own line, at most a bound and no longer than `signal` (the request) or the turn;
 * one answered before its line settled calls `unsettled` (#5612 item 46). The model lent to pi's web search passes
 * both for each of its requests (#5612 item 53).
 */
export interface GoogleInferenceGate {
  admit(signal?: AbortSignal, unsettled?: () => void): Promise<string | null>;
  holds(recorded?: (line: Promise<void>) => void): string | null;
}

export interface MakeBridgeOptions {
  promptText: string;
  backendId: string;
  /** The backend's declared `bridgeToolPrefix`; null when it exposes no bridge tools. */
  bridgeToolPrefix: string | null;
  recorder?: TurnRecorder | undefined;
  /**
   * Called once, with the first session id `session_info` names. A new
   * conversation has no id until then, so anything keyed by the session
   * that must be written for this turn's prompt waits for it here.
   */
  onSessionNamed?: ((sessionId: string) => void) | undefined;
  onTerminalFailure?: ((sessionId: string, failure: TurnFailure) => void) | undefined;
  /** The time zone the device reported with this turn's message (#916); a schedule without a zone uses it. */
  clientTimeZone?: string | undefined;
  /** Called before this turn's own result frame goes out. */
  onTurnResult?: ((sessionId: string) => void) | undefined;
  /** The pill label the request already has, read when the session is named (#1004). */
  promptLabel?: (() => string | undefined) | undefined;
  applicationPolicy?: BrainApplicationPolicy | undefined;
  /** Frozen policy protection captured after this turn's gate admission. */
  protectedPaths?: readonly string[] | undefined;
  /** Frozen workspace mode for privileged tools that run outside the worker mount. */
  workspaceReadOnly?: boolean;
  workerProfile?: WorkerProfileBinding | undefined;
  onUsage?: ((usage: TurnUsage, backstop?: boolean) => TurnUsage | void) | undefined;
  pricingContext?:
    | { billingMode?: BillingMode; pricingRoute?: PricingRoute; outputSpeed?: "fast" }
    | undefined;
  mainModel?: MainModelBinding | undefined;
  /** The admitted turn's masked provider folders (`sandbox.providerMasks.folders`) and the policy that named them. */
  providerMasks?:
    | {
        folders: readonly string[];
        policy: TurnGovernancePolicy;
        typeFolders?: Readonly<Record<string, readonly string[]>>;
        recipient?: string;
      }
    | undefined;
  /**
   * The admitted turn's data tree (#2848, #2846) and, for a worker on the
   * startup view, that view's root: where its `Read` of a brain path resolves.
   */
  turnData?: { tree: TurnDataTree; view?: string } | undefined;
  /**
   * The governed turn's frozen policy: hosted external compute is admitted
   * only under it (#3108). `typeFolders` translates its type selectors to
   * folders for tool data routing (G2, #4029).
   */
  governance?:
    | { policy: TurnGovernancePolicy; typeFolders?: Readonly<Record<string, readonly string[]>> }
    | undefined;
  /**
   * The model provider this turn sends to, which a Google result would reach
   * (#5127), read at each Google call: null until the host can name it from
   * what the turn's inference relay reported (#5550). `generation` changes
   * whenever the recipient does, and `watch` hears each change.
   * `unclassified` says the recipient is null because the relay's credential
   * has no billing class (#5573).
   */
  trainingRecipient?:
    | {
        read():
          | import("@schlessera/brain-ui-sdk/tool-contracts").GoogleTrainingModelRecipient
          | null;
        unclassified(): boolean;
        generation(): number;
        watch(listener: () => void): () => void;
      }
    | undefined;
}

interface WorkerProfileBinding {
  origin: "interactive" | "voice";
  actualProfile: "governed" | "strict";
  draftId?: string;
  preference?: "governed" | "strict";
}
interface MainModelBinding {
  current(): string | null;
  bind(model: string): void;
}

/**
 * The turn identity and authority checks every capability shares, captured
 * when the bridge is built. A backend can still emit late frames through this
 * bridge after its startTurn resolved, and the slot's fields are re-minted for
 * each queued follow-up: reading the live fields would attribute those to the
 * NEXT turn.
 */
export interface BridgeContext {
  readonly host: WsHost;
  readonly turn: RunningTurn;
  readonly backendId: string;
  readonly bridgeToolPrefix: string | null;
  readonly turnId: string;
  readonly requestId: string | undefined;
  readonly principalId: string;
  readonly authorization: RunningTurn["authorization"];
  readonly signal: AbortSignal;
  /** The host work this bridge's turn runs, not whatever the slot runs after a late frame arrives. */
  readonly work: RunningTurn["work"];
  readonly recorder: TurnRecorder | undefined;
  readonly mainModel: MainModelBinding | undefined;
  readonly workerProfile: WorkerProfileBinding | undefined;
  /**
   * Read when the bridge is built, like the identity above. It reads what the
   * turn's principal may read, through the reader the Activity stream builds
   * for a connection of that principal (#5942).
   */
  readonly queryActivity:
    | ((query: import("@schlessera/brain-ui-sdk/server").ActivityQuery) => Record<string, unknown>)
    | undefined;
  /** This bridge's announced session identity must commit before its first approval snapshot. */
  readonly sessionBinding: { pending?: Promise<void>; failed: boolean };
  /** The turn's own authority: its identity, authorization and principal are current. */
  principalIsAuthorized(): boolean;
  /** Final host effects require qualified input recording independently of principal authority. */
  recordingAvailable(): boolean;
  scopePaused(): boolean;
  isAuthorized(): boolean;
  /** `held`, or a healthy sibling's pending evidence write unless `evidence` is false (#4578). */
  holdOf(held: () => boolean, evidence?: boolean): AuthorityHold;
  readonly hold: AuthorityHold;
  /** `hold` without pending evidence: a Network taint card admits a sibling's pending write itself (#4966). */
  readonly pauseHold: AuthorityHold;
  assertAuthority(): void;
  afterHolds<T>(effect: () => T, holds?: boolean | AuthorityHold): Promise<Awaited<T>>;
  /** Share state is a server record, not Markdown: a hold that begins mid-call does not void it. */
  current(): boolean;
  /** The name a backend registers a brain-ui bridge tool under; the bare name, as a label, where it registers none. */
  toolName(name: string): string;
  /**
   * Host bridge tools run outside the worker's mounts, so they refuse the
   * folders the worker masks, with one governance event per refused call (#2690).
   */
  readonly maskGuard: ProviderMaskGuard | undefined;
  /** Shared live admission safety facade for both bridge context holds and `bridge.admissionSafety` (#6204). */
  readonly admissionSafety: AdmissionSafety | undefined;
}

export function createBridgeContext(
  host: WsHost,
  turn: RunningTurn,
  options: MakeBridgeOptions,
): BridgeContext {
  const { backendId, bridgeToolPrefix, recorder, mainModel, workerProfile, providerMasks } =
    options;
  const turnId = turn.turnId;
  const principalId = turn.principalId;
  const activityQuery = host.activity?.query;
  const authorization = turn.authorization;
  const signal = turn.abortController.signal;
  const work = turn.work;
  const principalIsAuthorized = () =>
    turn.turnId === turnId &&
    turn.startedAt !== undefined &&
    authorization.valid &&
    authorization.expiresAt > Date.now() &&
    !turn.cancelled &&
    host.isPrincipalAuthorized(principalId);
  const current = () => !signal.aborted && principalIsAuthorized();
  let authorityEpoch = 0n,
    previousCurrent = current();
  const safety = host.activity?.governanceDb
    ? createEffectiveSafety(host.activity.governanceDb, {
        brain: host.brainPath,
        turnId,
        sessionId: () => turn.sessionId ?? null,
        policyHash: options.governance?.policy.hash ?? null,
        writes: host.activity.governanceWrites,
        trust: host.safetyTrust,
        signal,
        authority: () => {
          // Journal/scope holds retain their existing wait semantics; they are
          // not principal revocation and do not mint a new authority epoch.
          const nowCurrent = current();
          if (nowCurrent !== previousCurrent) {
            authorityEpoch++;
            previousCurrent = nowCurrent;
          }
          return { current: nowCurrent, epoch: String(authorityEpoch) };
        },
      })
    : undefined;
  const recordingAvailable = () => {
    try {
      return safety?.read().recordingAvailable ?? true;
    } catch {
      return false;
    }
  };
  // A healthy sibling's evidence write pending in this turn's scope stops its
  // host effects for a while and revokes nothing (#4578), as at tool
  // admission (#4569). One unchanged pending state holds them for at most
  // EVIDENCE_HOLD_MS from the first check that meets it; still pending after
  // that, it reads as unavailable recording and refuses as before. Recorder
  // loss, a failed write and revocation are never pending.
  let evidenceHeld: { revision: string; since: number } | undefined;
  const evidencePending = () => {
    let now;
    try {
      now = safety?.read();
    } catch {
      now = undefined;
    }
    if (
      !now?.recordingPending ||
      now.recordingAvailable ||
      now.operationRecordingAvailable !== true ||
      !now.authorityCurrent
    ) {
      evidenceHeld = undefined;
      return false;
    }
    if (evidenceHeld?.revision !== now.evidenceRevision)
      evidenceHeld = { revision: now.evidenceRevision, since: performance.now() };
    return performance.now() - evidenceHeld.since < EVIDENCE_HOLD_MS;
  };
  // A journal observation or a scope pause stops host effects for a while but
  // revokes nothing (#2853). An effect waits for one, bounded, and checks again;
  // `isAuthorized` stays false while one is active, so nothing commits under it.
  const scopePaused = () => !!host.scope?.isPaused(turnId);
  const isAuthorized = () =>
    principalIsAuthorized() && recordingAvailable() && !host.journal?.isHeld() && !scopePaused();
  // Evidence changes can wake a held effect before the next poll. The wait still checks the
  // current state, including scope pauses and revocation, which have no event here.
  const holdOf = (held: () => boolean, evidence = true): AuthorityHold => ({
    waitMs: AUTHORITY_HOLD_WAIT_MS,
    ...(evidence && safety ? { subscribe: safety.subscribe } : {}),
    active: () =>
      !signal.aborted && principalIsAuthorized() && (held() || (evidence && evidencePending())),
    settled: () => (host.journal?.isHeld() ? host.journal.idle() : new Promise(() => {})),
  });
  const paused = () => !!host.journal?.isHeld() || scopePaused();
  const hold = holdOf(paused),
    pauseHold = holdOf(paused, false);
  const assertAuthority = () => {
    if (signal.aborted || !isAuthorized())
      throw new Error("This turn no longer has current principal authority.");
  };
  /**
   * Starts `effect` after earlier journal work and, with `holds` (`hold`, or
   * the one given), once no hold remains, checked in the same tick it
   * starts. A hold that begins after
   * `idle()` resolves is waited out, bounded, rather than read as revoked
   * authority. Revocation or cancellation ends either wait at once; `effect`
   * still makes its own final check. Both waits share one bound: journal work
   * still pending at it, or found finished only by a recheck past it (#6110),
   * and a hold whose recheck runs only once it passed, whatever that recheck
   * finds (#6074), refuse as a hold that outlasted it: `effect` never starts
   * past its bound.
   */
  const afterHolds = async <T>(
    effect: () => T,
    holds: boolean | AuthorityHold = true,
  ): Promise<Awaited<T>> => {
    const deadline = Date.now() + hold.waitMs;
    let inTime = true;
    if (host.journal && !isTurnJournalIdle(host.journal)) {
      let idle = false;
      const idled = host.journal.idle().then(() => {
        idle = true;
      });
      inTime = await waitWhile(
        () => !idle && !signal.aborted && principalIsAuthorized(),
        () => idled,
        signal,
        deadline,
      );
    }
    const waited = holds === false ? undefined : holds === true ? hold : holds;
    while (inTime && waited?.active()) inTime = await waitForAuthority(waited, signal, deadline);
    // Rechecked in this tick. A wait that ended past the bound, with the turn neither cancelled nor revoked, is a hold
    // that outlasted it, even when its late recheck found it cleared (#6074) or found the journal's work finished
    // (#6110); cancellation and revocation are left to `effect`'s own final check.
    if (waited?.active() || (!inTime && !signal.aborted && principalIsAuthorized()))
      throw new Error(
        "This turn's host effect stayed held by a journal observation or a scope pause past the wait bound; nothing was applied.",
      );
    return await effect();
  };
  const maskGuard = providerMasks?.folders.length
    ? createProviderMaskGuard({
        folders: providerMasks.folders,
        policy: providerMasks.policy.policy,
        ...(providerMasks.typeFolders ? { typeFolders: providerMasks.typeFolders } : {}),
        ...(providerMasks.recipient ? { recipient: providerMasks.recipient } : {}),
        record: (refusal) =>
          host.catalog.recordGovernanceEvent?.({
            kind: "provider_mask_refusal",
            turnId,
            sessionId: turn.sessionId,
            actor: work?.posture === "voice" ? "voice" : "interactive",
            model: mainModel?.current() ?? null,
            profile: workerProfile?.actualProfile ?? null,
            payload: { ...refusal, policyHash: providerMasks.policy.hash },
          }),
      })
    : undefined;
  return {
    host,
    turn,
    backendId,
    bridgeToolPrefix,
    turnId,
    requestId: turn.requestId,
    principalId,
    authorization,
    signal,
    work,
    recorder,
    mainModel,
    workerProfile,
    queryActivity: activityQuery
      ? (query) =>
          activityQuery(query, {
            principalId,
            viewer: (principal) => hostActivityViewer(host, principal),
          })
      : undefined,
    sessionBinding: { failed: false },
    principalIsAuthorized,
    recordingAvailable,
    scopePaused,
    isAuthorized,
    holdOf,
    hold,
    pauseHold,
    assertAuthority,
    afterHolds,
    current,
    toolName: (name: string) => visibleToolName(name, bridgeToolPrefix ?? ""),
    maskGuard,
    admissionSafety: safety,
  };
}

/** A slice of the bridge one capability factory contributes. */
export type BridgeSlice<K extends keyof BackendBridge> = Pick<BackendBridge, K>;

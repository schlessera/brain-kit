import { hostToolName } from "../agent/host-tool-names.js";
import { createProviderExposures } from "../brain/provider-exposure.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { readsIndex, type IndexBatch } from "../brain/index-batch.js";
import { staleReadRefusal } from "../brain/turn-data-tree.js";
import type { RunningTurn } from "./turns.js";
import type { WsHost } from "./host.js";
import {
  createBridgeContext,
  type BridgeContext,
  type GoogleInferenceGate,
  type MakeBridgeOptions,
} from "./bridge-capabilities/context.js";
import {
  createEmission,
  createTurnTranscript,
  type TurnTranscript,
} from "./bridge-capabilities/emission.js";
import { createActivity, guardMaskedRecords, openInbox } from "./bridge-capabilities/activity.js";
import { createPermissions } from "./bridge-capabilities/permissions.js";
import { createAsks } from "./bridge-capabilities/asks.js";
import {
  createLocationAndMask,
  createMaskApplicationSlice,
} from "./bridge-capabilities/location-mask.js";
import { createMarkupSlice } from "./bridge-capabilities/markup.js";
import { createSecretCaptureSlice } from "./bridge-capabilities/secret.js";
import { createPolicyProposal } from "./bridge-capabilities/policy-proposal.js";
import { createApplication } from "./bridge-capabilities/application.js";
import { createScratch } from "./bridge-capabilities/scratch.js";
import { createAttachmentRead } from "./bridge-capabilities/attachments.js";
import { createWebAccess } from "./bridge-capabilities/web.js";
import { sessionTaint } from "../governance/session-taint.js";
import type { GithubOutwardAction } from "../github/host.js";
import type { GoogleToolsTurn } from "../google/host.js";
import type { GoogleWriteStanding } from "../google/write-engine.js";
import type { ProviderExposure } from "../brain/governance-policy.js";
import { recipientRouting } from "../web-tools/routing.js";
import { approvalAnswer } from "./approval-answer.js";
import { retainTurnSessionBinding } from "./bridge-session-binding.js";

export { emitTurnError } from "./bridge-capabilities/turn-error.js";

type IndexObservation = Parameters<IndexBatch["barrier"]>[1];
const turnIndexSettlers = new WeakMap<
  BackendBridge,
  (observation?: IndexObservation) => Promise<void>
>();
const turnIndexPending = new WeakMap<BackendBridge, () => boolean>();
export function hasPendingTurnIndex(bridge: BackendBridge): boolean {
  return turnIndexPending.get(bridge)?.() ?? false;
}
const googleTurns = new WeakMap<BackendBridge, (sourceToolUseId?: string) => GoogleToolsTurn>();
/**
 * The turn as the Google host sees it, bound by this bridge (#4207): what each Gmail call runs under, and what the
 * training gate decides a turn's inference under before the chat's retained Google results reach its model (#5547).
 * Absent for a backend without the host Google tools.
 */
export function googleTurnOf(
  bridge: BackendBridge,
): ((sourceToolUseId?: string) => GoogleToolsTurn) | undefined {
  return googleTurns.get(bridge);
}
/** Each turn's inference gate, set once its relay is prepared; every relay the turn lends its model to uses it (#5547 review F3). */
const googleInferenceGates = new WeakMap<BackendBridge, GoogleInferenceGate>();
export function setGoogleInferenceGate(bridge: BackendBridge, gate: GoogleInferenceGate): void {
  googleInferenceGates.set(bridge, gate);
}

/**
 * At turn end: flush the index updates this turn's applications queued.
 * Rejects when that update fails; each application's Activity record has
 * already received the outcome, and its paths stay queued for the next reader.
 */
export function settleTurnIndex(
  bridge: BackendBridge,
  observation?: IndexObservation,
): Promise<void> {
  return turnIndexSettlers.get(bridge)?.(observation) ?? Promise.resolve();
}

/**
 * Build the per-turn bridge the backend drives (#2516): one slice per
 * capability, composed in a fixed order, with the live-authority wrapper last.
 */
export async function makeBridge(
  host: WsHost,
  turn: RunningTurn,
  options: MakeBridgeOptions,
): Promise<BackendBridge> {
  // Hosts without governed admission still expose privileged applications.
  // Freeze their ordinary default here, before any bridge capability opens.
  if (options.workspaceReadOnly === undefined && host.brainPath)
    options = {
      ...options,
      workspaceReadOnly: Boolean(
        lstatSync(join(host.brainPath, "workspaces"), { throwIfNoEntry: false }),
      ),
    };
  const applicationPolicy = options.applicationPolicy
    ? { ...options.applicationPolicy, lock: host.workerLock }
    : undefined;
  const ctx = createBridgeContext(host, turn, options);
  const transcript = createTurnTranscript(ctx);
  // Captures the turn's draft and retry fields now, with its identity.
  const emission = createEmission(ctx, transcript, options);
  const inbox = openInbox(ctx, options.protectedPaths, options.workspaceReadOnly);
  if (ctx.work?.posture !== "voice")
    await host.inboxTools?.shares?.start(
      ctx.principalId,
      ctx.turnId,
      turn.sessionId ?? undefined,
      turn.shareId,
      ctx.current,
    );
  // Capabilities that ask for a permission read the composed bridge when they
  // ask, so they reach the wrapped `requestPermission` installed below.
  let bridge: BackendBridge | undefined;
  const self = () => bridge!;
  bridge = {
    ...inbox,
    ...createScratch(ctx),
    ...emission,
    ...createPermissions(ctx, self),
    ...createActivity(ctx, transcript, options),
    ...createAsks(ctx),
    ...createLocationAndMask(ctx),
  };
  Object.assign(bridge, createPolicyProposal(ctx, self));
  let turnIndex: IndexBatch | undefined;
  if (host.brainPath && applicationPolicy) {
    const application = createApplication(ctx, self, host.brainPath, applicationPolicy, options);
    turnIndex = application.indexBatch;
    Object.assign(bridge, application.slice);
    if (ctx.backendId === "claude" || ctx.backendId === "pi") {
      Object.assign(
        bridge,
        createMaskApplicationSlice(
          ctx,
          host.brainPath,
          applicationPolicy,
          bridge.requestMask!,
          options,
        ),
      );
      // Markup (#3975) exists only here: the server applies it end to end, so
      // a host without the application route has no markup to offer.
      Object.assign(bridge, createMarkupSlice(ctx, host.brainPath, applicationPolicy, options));
      // Hosted scratch pruning is part of the mask operation, including its
      // exact removals. No second, unrecorded prune callback is handed out.
      delete bridge.pruneScratch;
    }
  }
  applyIndexReads(ctx, bridge, turnIndex, options.turnData);
  // Reference source and managed worktrees (#2432): the host's record of this
  // turn supplies principal, views and generation; the call carries its input only.
  if (host.referenceTools)
    bridge.referenceAccess = (call) =>
      host.referenceTools!.call(ctx.turnId, ctx.principalId, call, ctx.signal);
  else if (host.refuseReference)
    bridge.referenceAccess = async (call) => host.refuseReference!(call.tool);
  applyExternalServices(ctx, bridge, transcript, options.governance, options.trainingRecipient);
  applyGoogleNoteRule(ctx, bridge, transcript);
  // The secret capture card (#5703): the host stores what the owner enters and answers the tool itself.
  if ((ctx.backendId === "claude" || ctx.backendId === "pi") && host.secretStore)
    Object.assign(bridge, createSecretCaptureSlice(ctx));
  // The schedule tools (#916): the turn names the creator, and the operator's answer to the host's card the approver.
  const scheduleTools = host.scheduleTools;
  if ((ctx.backendId === "claude" || ctx.backendId === "pi") && scheduleTools)
    bridge.schedules = (call) =>
      scheduleTools.call(
        {
          principalId: ctx.principalId,
          voice: ctx.work?.posture === "voice",
          clientTimeZone: options.clientTimeZone,
          toolName: ctx.toolName,
          requestPermission: (request) => self().requestPermission(request),
          answered: approvalAnswer,
          confirmAuthority: () => ctx.afterHolds(ctx.assertAuthority),
        },
        call,
      );
  Object.assign(bridge, createAttachmentRead(ctx, transcript));
  Object.assign(
    bridge,
    createWebAccess(ctx, transcript, options.governance, options.providerMasks, () =>
      googleInferenceGates.get(bridge),
    ),
  );
  guardMaskedRecords(ctx, bridge);
  // Every backend's worker can call these executors, whatever its name (#2538).
  applyLiveAuthority(ctx, bridge);
  if (ctx.admissionSafety) bridge.admissionSafety = ctx.admissionSafety;
  retainTurnSessionBinding(bridge, ctx);
  return bridge;
}

/**
 * External compute (#3108) and Apify (#3162). The host binds the caller, the
 * frozen policy, the approval surface, the mask guard and the credentials;
 * the call carries its own input only.
 */
function applyExternalServices(
  ctx: BridgeContext,
  bridge: BackendBridge,
  transcript: TurnTranscript,
  governance: MakeBridgeOptions["governance"],
  trainingRecipient?: MakeBridgeOptions["trainingRecipient"],
): void {
  const {
    host,
    turn,
    turnId,
    principalId,
    backendId,
    work,
    signal,
    maskGuard,
    mainModel,
    workerProfile,
    toolName,
    isAuthorized,
    recorder,
  } = ctx;
  // Withheld, not unguarded: another backend is offered none of these services.
  if (backendId !== "claude" && backendId !== "pi") return;
  // Governed turns only: the budget ledger and the frozen policy are theirs.
  if (host.computeTools && governance) {
    const posture = work?.posture === "voice" ? "voice" : "interactive";
    bridge.compute = host.computeTools.forTurn({
      turnId,
      principalId,
      sessionId: () => turn.sessionId ?? undefined,
      policy: governance.policy.policy,
      policyHash: governance.policy.hash,
      posture,
      noGrantSurface: posture === "voice",
      autonomous: false,
      hasClient: () => host.clients.hasClients(),
      ...(maskGuard ? { maskGuard } : {}),
      toolName,
      requestPermission: (request) => bridge.requestPermission(request),
      isCurrent: () => !signal.aborted && isAuthorized(),
      govern: (event) =>
        host.catalog.recordGovernanceEvent?.({
          ...event,
          turnId,
          sessionId: turn.sessionId,
          actor: posture,
          model: mainModel?.current() ?? null,
          profile: workerProfile?.actualProfile ?? null,
        } as never),
    });
  }
  // The context comes from this turn, never from the call. The approval
  // surface is this bridge's own, so voice and revoked turns refuse as they
  // do for every other card; the host also refuses a non-interactive turn.
  if (host.apify) {
    const apify = host.apify;
    bridge.apify = (call) =>
      apify.call(
        {
          turnId,
          principalId,
          sessionId: () => transcript.collectedSessionId ?? null,
          posture: work?.posture === "voice" ? "voice" : "interactive",
          approvals: { requestPermission: (request) => bridge.requestPermission(request) },
          signal,
        },
        call,
      );
  }
  // GitHub (#3797): the host holds the credential and records the session's
  // taint; the turn, never the call, names principal and session. Writes
  // (#3798) take the allow-list from this turn's admitted policy, and their
  // card from this bridge's own approval surface, so voice and revoked turns
  // refuse as they do for every other card. No policy, no writes. Reads and
  // searches are routed (G2, #4029) under the same frozen policy and the
  // conversation's recorded exposures; writes are not, their card is the gate.
  if (host.githubTools) {
    const github = host.githubTools;
    const sessionId = () => transcript.collectedSessionId ?? turn.sessionId ?? null;
    const routing = async (recipient: string) => {
      // Without the frozen policy nothing says which folders GitHub may receive.
      if (!governance) return "recipient_unproven" as const;
      // Before the conversation is named, nothing recorded says what it showed.
      const named = sessionId();
      let shown: ProviderExposure[] | undefined;
      if (named && host.governedTurns)
        try {
          shown = await host.governedTurns.exposures([named]);
        } catch {
          shown = undefined;
        }
      return recipientRouting(governance.policy.policy, governance.typeFolders, shown, recipient);
    };
    const posture = work?.posture === "voice" ? ("voice" as const) : ("interactive" as const);
    const write = {
      repositories: () => governance?.policy.policy.outward?.github?.repositories ?? null,
      posture,
      requestPermission: (request: Parameters<BackendBridge["requestPermission"]>[0]) =>
        bridge.requestPermission(request),
      toolName,
      tainted: () => {
        const writes = host.activity?.governanceWrites,
          db = host.activity?.governanceDb;
        return writes
          ? writes.taint(turnId, sessionId()) !== null
          : db
            ? sessionTaint(db, turnId, sessionId()) !== null
            : false;
      },
      isCurrent: () => !signal.aborted && isAuthorized(),
      // Awaited where the store can say whether it committed, so an approval that is not recorded sends nothing.
      govern: async (event: GithubOutwardAction) => {
        const input = {
          ...event,
          turnId,
          sessionId: sessionId(),
          actor: posture,
          model: mainModel?.current() ?? null,
          profile: workerProfile?.actualProfile ?? null,
        } as never;
        const writes = host.activity?.governanceWrites;
        if (writes) {
          await writes.record(input);
          return;
        }
        host.catalog.recordGovernanceEvent?.(input);
      },
    };
    bridge.github = (call) =>
      github.call({ turnId, principalId, sessionId, signal, routing, write }, call);
  }
  // Gmail (#4207): the host holds the credential, decides each call under
  // this turn's frozen policy and records the session's taint before a
  // content view returns; the turn, never the call, names principal, session
  // and posture. Every read is routed (G2) as the recipient `google` under the
  // same policy and the conversation's recorded exposures. Without a frozen
  // policy there is no google block, so Google is off for the turn. The turn
  // names the model provider a result would reach, for the training gate (#5127). The same turn is the one the
  // gate decides a turn's inference under, before the chat's retained Google results reach its model (#5547).
  if (host.googleTools || host.googleHistory) {
    const sessionId = () => transcript.collectedSessionId ?? turn.sessionId ?? null;
    const routing = async (recipient: string) => {
      if (!governance) return "recipient_unproven" as const;
      const named = sessionId();
      let shown: ProviderExposure[] | undefined;
      if (named && host.governedTurns)
        try {
          shown = await host.governedTurns.exposures([named]);
        } catch {
          shown = undefined;
        }
      return recipientRouting(governance.policy.policy, governance.typeFolders, shown, recipient);
    };
    const tainted = () => {
      const writes = host.activity?.governanceWrites,
        db = host.activity?.governanceDb;
      return writes
        ? writes.taint(turnId, sessionId()) !== null
        : db
          ? sessionTaint(db, turnId, sessionId()) !== null
          : true;
    };
    const googleState = host.googleState;
    const exposureReads = host.activity?.governanceDb
      ? createProviderExposures(host.activity.governanceDb)
      : undefined;
    const write = {
      signal,
      requestPermission: (request: Parameters<BackendBridge["requestPermission"]>[0]) =>
        bridge.requestPermission(request),
      toolName,
      isCurrent: () => !signal.aborted && isAuthorized(),
      // Why the turn is not current (#6027): only its end reads as the turn ending. A journal observation, a scope
      // pause or a sibling's pending evidence write is a hold the engine waits out, bounded, as other host effects do.
      standing: (): GoogleWriteStanding =>
        signal.aborted || turn.cancelled || turn.turnId !== turnId
          ? "ended"
          : !ctx.principalIsAuthorized()
            ? "revoked"
            : isAuthorized()
              ? "current"
              : ctx.hold.active()
                ? "held"
                : "unrecorded",
      hold: ctx.hold,
      safety: () => {
        if (!bridge.admissionSafety) throw new Error("Google admission safety unavailable");
        return bridge.admissionSafety.read();
      },
      routingNow: () => {
        if (!governance || !exposureReads || !sessionId()) return "recipient_unproven" as const;
        return (
          recipientRouting(
            governance.policy.policy,
            governance.typeFolders,
            exposureReads.forSessions([sessionId()!]),
            "google",
          ) ?? ("allowed" as const)
        );
      },
      record: async (
        ...args: Parameters<NonNullable<typeof googleState>["commitGoogleDecision"]>
      ) => {
        if (!googleState) throw new Error("Google decision recorder unavailable");
        return googleState.commitGoogleDecision(...args);
      },
    };
    const googleTurn = (sourceToolUseId?: string): GoogleToolsTurn => ({
      write,
      turnId,
      principalId,
      sessionId,
      signal,
      sourceToolUseId,
      posture: work?.posture === "voice" ? "voice" : "interactive",
      policy: () => governance?.policy.policy.google ?? null,
      policyHash: () => governance?.policy.hash ?? null,
      requestPermission: (request) => bridge.requestPermission(request),
      // A read card's allowing answer that never left (#5604 item 9): its resolution is marked and sent again.
      cardAnswerWithheld: (toolUseId, withheld) => {
        host.coordinator.markApprovalWithheld(toolUseId, turnId, withheld);
      },
      toolName,
      isCurrent: () => !signal.aborted && isAuthorized(),
      routing,
      tainted,
      trainingRecipient: () => trainingRecipient?.read() ?? null,
      trainingGeneration: () => trainingRecipient?.generation() ?? 0,
      trainingRecipientUnclassified: () => trainingRecipient?.unclassified() ?? false,
      // Who could be shown a card now (#5550): the training warning is raised, and first delivered, only while the
      // owner is connected; once delivered it waits across a disconnect like any approval (#5573), and is withdrawn
      // only when the recipient changes.
      connectedPrincipals: () => host.clients.principalIds(),
      watch: (listener) => trainingRecipient?.watch(listener) ?? (() => {}),
      // The host's mark reaches this turn's Activity at once (#5537), whichever frames named the call.
      chatMarked: () => recorder?.markGoogleChat(),
    });
    googleTurns.set(bridge, googleTurn);
    const google = host.googleTools;
    if (google)
      bridge.google = (call, sourceToolUseId) => google.call(googleTurn(sourceToolUseId), call);
  }
}

/**
 * The Google note rule (#5126): a write this turn would put into the brain is
 * checked against the chat's Google content results, and a copied mail waits
 * for the owner's card. The turn names the chat and posture. It binds every
 * backend, shipped or not (#2538).
 */
function applyGoogleNoteRule(
  ctx: BridgeContext,
  bridge: BackendBridge,
  transcript: TurnTranscript,
): void {
  const { host, turn, principalId, work, signal, isAuthorized } = ctx;
  if (!host.googleNoteGuard) return;
  const guard = host.googleNoteGuard;
  const turnFacts = {
    principalId,
    sessionId: () => transcript.collectedSessionId ?? turn.sessionId ?? null,
    posture: work?.posture === "voice" ? ("voice" as const) : ("interactive" as const),
    requestPermission: (request: Parameters<BackendBridge["requestPermission"]>[0]) =>
      bridge.requestPermission(request),
    isCurrent: () => !signal.aborted && isAuthorized(),
    connectedPrincipals: () => host.clients.principalIds(),
  };
  bridge.googleNoteRule = (write) =>
    guard.check(turnFacts, {
      ...write,
      toolName: hostToolName(write.toolName, ctx.bridgeToolPrefix),
    });
}

/**
 * Index-dependent reads wait for every application committed before them,
 * in any turn; the end of this turn flushes what is still queued (#2835).
 */
export function applyIndexReads(
  ctx: Pick<BridgeContext, "host" | "signal">,
  bridge: BackendBridge,
  turnIndex: IndexBatch | undefined,
  turnData: MakeBridgeOptions["turnData"],
): void {
  const { host, signal } = ctx;
  const indexBatch = turnIndex ?? host.indexBatch;
  if (turnData) {
    // The worker reads the turn's own index, so only its own update gates
    // a read; the live brain's still settles at the end of the turn (#2848).
    const { tree, view } = turnData;
    bridge.awaitIndex = async (toolName, input) => {
      // A Claude file tool sees the startup view at the brain path: what this
      // turn applied is current only through the brain tools (2026-10-25 ruling).
      const refusal =
        tree.mount && host.brainPath
          ? staleReadRefusal(tree, host.brainPath, view, toolName, input)
          : undefined;
      if (refusal) throw new Error(refusal);
      if (readsIndex(toolName)) await tree.barrier(signal);
    };
  } else if (indexBatch)
    bridge.awaitIndex = async (toolName) => {
      if (readsIndex(toolName)) await indexBatch.barrier(signal);
    };
  if (indexBatch && turnIndex) turnIndexPending.set(bridge, () => turnIndex!.pending());
  if (indexBatch && turnIndex)
    turnIndexSettlers.set(bridge, (observation) =>
      turnIndex!.pending() ? turnIndex!.barrier(undefined, observation) : Promise.resolve(),
    );
}

/**
 * Openers that check `drainedReason` before they ask anyone: on a drained turn
 * each only refuses, and says why the turn ended (#3553).
 */
const REFUSES_ONCE_DRAINED: ReadonlySet<string> = new Set([
  "requestPermission",
  "askUser",
  "askUserList",
  "askUserRank",
  "askUserForm",
  "getLocation",
  "requestMask",
] satisfies (keyof BackendBridge)[]);

/**
 * A worker may invoke a bridge executor without the runtime's permission
 * hook. Check live server authority on every parent effect, not only at
 * tool admission. Voice retains the same narrower named capabilities.
 */
export function applyLiveAuthority(
  ctx: Pick<
    BridgeContext,
    | "host"
    | "turn"
    | "turnId"
    | "work"
    | "afterHolds"
    | "assertAuthority"
    | "principalIsAuthorized"
    | "signal"
    | "pauseHold"
  >,
  bridge: BackendBridge,
): void {
  const { work, afterHolds, assertAuthority, principalIsAuthorized, signal, pauseHold } = ctx;
  const drained = () => ctx.host.coordinator.drainedReason(ctx.turn, ctx.turnId) !== undefined;
  for (const name of [
    "requestPermission",
    "askUser",
    "askUserList",
    "askUserRank",
    "askUserForm",
    "getLocation",
    "queryActivity",
    "requestMask",
    "requestImageMarkup",
    "requestSecret",
    "pruneScratch",
    "inboxList",
    "inboxGet",
    "inboxAdd",
    "resolveAction",
    "completeShare",
    "referenceAccess",
    "compute",
    "apify",
    "github",
    "google",
    "readAttachment",
    "webAccess",
    "schedules",
  ] as const) {
    const original = bridge[name];
    if (!original) continue;
    (bridge as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      if (name === "requestPermission" && work?.posture === "voice")
        return Promise.resolve({ behavior: "deny", message: "Voice cannot grant tools." });
      const first =
        name === "requestPermission"
          ? (args[0] as { toolName?: string; networkCard?: unknown } | undefined)
          : undefined;
      const isNetworkTaintCard = first?.toolName === "Network" && first?.networkCard !== undefined;
      try {
        // Other effects wait out a sibling's pending evidence write as a hold (#4578).
        return await afterHolds(
          () => {
            if (REFUSES_ONCE_DRAINED.has(name) && drained())
              return (original as (...input: unknown[]) => unknown)(...args);
            if (isNetworkTaintCard) {
              // Network taint cards allow sibling `recordingPending` writes and check
              // non-pending recording health + authority inside `createPermissions` (#4966).
              if (signal.aborted || !principalIsAuthorized())
                throw new Error("This turn no longer has current principal authority.");
            } else {
              assertAuthority();
            }
            if (
              work?.posture === "voice" &&
              [
                "askUserList",
                "askUserRank",
                "askUserForm",
                "requestMask",
                "requestImageMarkup",
                "requestSecret",
                "pruneScratch",
              ].includes(name)
            )
              throw new Error("This capability is outside the voice membership.");
            return (original as (...input: unknown[]) => unknown)(...args);
          },
          isNetworkTaintCard ? pauseHold : true,
        );
      } catch (error) {
        return Promise.reject(error);
      }
    };
  }
}

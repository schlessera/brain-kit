import { isActivityStoreOffloop } from "../activity/store-capabilities.js";
import { createTurnLifecycle } from "../activity/turn-lifecycle.js";
import { withChatFiles } from "../attachments/context.js";
import type {
  ChatImageAttachment,
  ClientEnvironment,
  LocalExchange,
  MessageSource,
  ThinkingLevel,
} from "@schlessera/brain-ui-sdk/protocol";
import type { SentDraftRef } from "../drafts/store.js";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import type { WSContext } from "./clients.js";
import { withSessionId, withTurnScope } from "./frames.js";
import { HOST_STOP_REASONS, hostStopOf } from "./host-stop.js";
import { withLocalContext } from "./local-exchanges.js";
import { carriedAdmissionRefusal } from "../attachments/carry.js";
import { acceptDraft, type PhotoSetChanged } from "./drafts.js";
import { acceptQueueEnd, acceptRequest } from "./recovery.js";
import type {
  AuthorizationContext,
  HostWork,
  LateAnswer,
  QueuedFollowUp,
  RunningTurn,
} from "./turns.js";
import { heldUntil, queuedBytes, queuedFollowUpBytes } from "./turns.js";
import type { WsHost } from "./host.js";
import { MAX_SESSION_QUEUE, QUEUE_MAX_BYTES, QUEUE_WARN_BYTES } from "./limits.js";
import { emitTurnError } from "./bridge.js";
import { chatHoldsGoogleData } from "./bridge-capabilities/turn-error.js";
import { resolveTurnTarget } from "./routing.js";
import {
  beginSlotStart,
  bindRequest,
  closeSessionSlot,
  dequeueRequest,
  dropHandedOver,
  firstRequest,
  registerSessionSlot,
  releaseActive,
  reportRoutingFailure,
  requestLifecycle,
} from "./session-run/slot.js";
import { publishTurnStatus } from "./session-run/teardown.js";
import { mayActOnSession, sessionNotFound } from "./session-recovery.js";
import { runSlotTurn } from "./session-run/turn.js";
import type { HandoffHooks, RunSessionInput, TurnLifecycle } from "./session-run/types.js";
import { REVOKED_REASON } from "./turns.js";

export { resolveRunBilling } from "./session-run/billing.js";
export type { HandoffHooks } from "./session-run/types.js";

/**
 * A queue lease that also settles the work it carries. Every queue exit
 * releases its lease exactly once, so a dropped entry's work settles as
 * cancelled; one that ran has already settled with its real outcome. A late
 * answer it carries is lost the same way, unless its turn reached the
 * backend first (#6497).
 */
function leaseFor(
  authorization: AuthorizationContext,
  work: HostWork | undefined,
  lateAnswer: LateAnswer | undefined,
  sendOrder: number,
): () => void {
  const release = authorization.retain();
  if (!work && !lateAnswer) return release;
  return () => {
    release();
    work?.settle("cancelled", { reason: "Removed from the session queue before it ran" });
    lateAnswer?.lost(sendOrder);
  };
}

/**
 * Run one session slot: the initial turn, then any queued follow-up turns in
 * order. The host owns per-turn cancellation (AbortController + timeout). Never
 * throws — runtime failures are emitted as error frames.
 */
export async function runSession(host: WsHost, initial: RunSessionInput): Promise<void> {
  if (host.closing) throw new Error("The host is shutting down; no new turn was started.");
  const turnId = crypto.randomUUID();
  if (initial.historyOwnerId && initial.authorization.valid)
    host.dialogue.adoptTurn(turnId, initial.historyOwnerId, initial.authorization.principalId);
  const releaseAuthorization = initial.authorization.retain();
  const lifecycle = host.activity
    ? createTurnLifecycle(
        host.activity.store,
        turnId,
        initial.sessionId ?? null,
        Date.now(),
        () => host.activity!.stream.pump(),
        undefined,
        initial.authorization.principalId,
        { buildRevision: host.activity.buildRevision },
      )
    : undefined;
  const task = runRetainedSession(host, initial, turnId, lifecycle);
  host.turnTasks.add(task);
  try {
    await task;
  } catch (error) {
    lifecycle?.finish("error", error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    host.dialogue.retireTurn(turnId);
    lifecycle?.finish("cancelled", "The session ended before backend entry");
    // Every early exit (cancelled while routing, revoked) lands here; a work
    // item that ran has settled already and ignores this.
    try {
      initial.work?.settle("cancelled", { reason: "The session ended before this request ran" });
      // A late answer whose run ended before the backend gives its question back (#6497).
      initial.lateAnswer?.lost();
    } finally {
      try {
        releaseAuthorization();
      } finally {
        try {
          initial.handoffHooks?.onSettled();
        } finally {
          host.turnTasks.delete(task);
        }
      }
    }
  }
}

/**
 * The slot's lifecycle: setup, then each request in queue order, then
 * teardown. Each request is bound to the slot, run as one turn
 * (`session-run/turn.ts`), and the slot advances to the session and profile
 * that turn left behind. Every state transition the slot makes between two
 * awaits runs in one synchronous step here: routing's end and the turn's
 * registration, and a turn's result and the next dequeue or the slot's close.
 */
/**
 * Lifecycles queued onto a starting or running slot (#6083). Recorded at
 * enqueue time so cancelled, revoked, or evicted follow-ups whose `acceptedAt`
 * write was still in flight off-loop are still awaited before `runSession()`
 * resolves, even after `cancelAll` / `cancelTurn` / `revokePrincipals` removes
 * them from `queue`.
 */
const SLOT_LIFECYCLES = new WeakMap<object, Set<TurnLifecycle>>();

async function runRetainedSession(
  host: WsHost,
  initial: RunSessionInput,
  initialTurnId: string,
  initialLifecycle: TurnLifecycle | undefined,
): Promise<void> {
  const lifecycles = new Set<TurnLifecycle>(initialLifecycle ? [initialLifecycle] : []);
  const collectQueuedLifecycles = (entries: readonly (QueuedFollowUp | null | undefined)[]) => {
    for (const entry of entries) if (entry?.lifecycle) lifecycles.add(entry.lifecycle);
  };
  const settleLifecycles = async () => {
    if (!isActivityStoreOffloop(host.activity?.store)) return;
    await Promise.all([...lifecycles].map((item) => item.settled()));
  };
  const starting = beginSlotStart(host, initial);
  SLOT_LIFECYCLES.set(starting, lifecycles);
  let target: Awaited<ReturnType<typeof resolveTurnTarget>> | undefined;
  let storedOutputSpeed: import("@schlessera/brain-ui-sdk/protocol").OutputSpeed | null = null;
  let routingFailed = false;
  try {
    target = await resolveTurnTarget(
      host.registry,
      host.catalog,
      initial.sessionId,
      initial.providerId,
    );
    // A handoff's carried originals were admitted for the profile it named; routing falls back to another backend
    // when that profile is gone by now, which admits them again or refuses before any session exists (#5708).
    if (initial.handoffHooks && initial.attachmentFiles?.length) {
      const refused = carriedAdmissionRefusal(
        target.backend.id,
        initial.attachmentFiles.map((file) => ({
          name: file.incomingName || file.name,
          reader: file.reader,
        })),
      );
      if (refused) throw new Error(refused);
    }
    // A Retry-on goes to the profile the owner chose or nowhere (#5692): routing's fallback could be the profile that
    // refused it. Refused here, before any session exists, its reservation is given back.
    // Keyed on the retry itself, never only on the `retried` marker.
    if (
      (initial.retried || (initial.isRetry && initial.handoffHooks)) &&
      !initial.sessionId &&
      target.profileId !== initial.providerId
    )
      throw new Error("The chosen profile is no longer available. Choose another one.");
    // A resume's stored speed is read here, where a failed read is a routing
    // failure that settles every queued follow-up (#4310, round 3 F9).
    if (initial.sessionId)
      storedOutputSpeed = host.catalog.getStoredOutputSpeed?.(initial.sessionId) ?? null;
  } catch (err) {
    routingFailed = true;
    collectQueuedLifecycles(starting.queue);
    reportRoutingFailure(host, initial, starting, err, initialLifecycle);
  } finally {
    host.coordinator.endStarting(initial.sessionId, starting);
  }
  if (routingFailed || !target) {
    // In this step, before any later message can start a turn (#6497).
    initial.lateAnswer?.lost();
    await settleLifecycles();
    return;
  }
  collectQueuedLifecycles(starting.queue);
  const slot = registerSessionSlot(
    host,
    initial,
    starting,
    target,
    initialTurnId,
    storedOutputSpeed,
  );
  if (!slot) {
    initialLifecycle?.finish("cancelled", "The session ended before backend entry");
    initial.lateAnswer?.lost();
    await settleLifecycles();
    return;
  }
  const { turn } = slot;
  SLOT_LIFECYCLES.set(turn, lifecycles);
  let next: QueuedFollowUp | null = firstRequest(initial, starting);
  let activeLifecycle = initialLifecycle;
  try {
    while (next && !turn.cancelled) {
      const current: QueuedFollowUp = next;
      const lifecycle = requestLifecycle(slot, current, initialLifecycle);
      if (lifecycle) lifecycles.add(lifecycle);
      activeLifecycle = lifecycle;
      if (current.queuedAt !== undefined) lifecycle?.mark("dequeuedAt");
      else lifecycle?.startAdmission();
      slot.releaseActive = current.releaseAuthorization;
      if (bindRequest(slot, current, lifecycle) === "revoked") {
        slot.resolvedProvider = undefined;
        dropHandedOver(slot, current, REVOKED_REASON);
        next = null;
        if (turn.queue[0]?.edits?.size) await settleEdits(host, turn);
        next = dequeueRequest(turn);
        host.coordinator.requestEnded(turn);
        continue;
      }
      next = null;
      const result = await runSlotTurn(slot, current, lifecycle);
      if (result.kind === "denied") {
        const { error } = result;
        lifecycle?.finish("denied", error instanceof Error ? error.message : String(error));
        emitTurnError(host, turn, error);
        current.work?.settle("error", {
          reason: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      if (result.kind === "revoked") {
        lifecycle?.finish("cancelled", REVOKED_REASON);
        releaseActive(slot);
        dropHandedOver(slot, current, REVOKED_REASON);
        if (turn.queue[0]?.edits?.size) await settleEdits(host, turn);
        next = dequeueRequest(turn);
        host.coordinator.requestEnded(turn);
        continue;
      }
      publishTurnStatus(
        { ...slot, clientReceiptEligible: result.clientReceiptEligible },
        result.outcome,
      );
      if (!result.outcome.cancelledBeforeStart && turn.sessionId) lifecycle?.mark("idleEmittedAt");
      else lifecycle?.flush();

      // Subsequent (queued) turns resume the now-known session and keep its
      // pin. turn.providerId is the resolved profile (set from initial routing
      // and re-pinned by session_info); carrying it forward stops a queued
      // follow-up from silently dropping onto the default profile/model/billing.
      slot.resumeId = turn.sessionId ?? slot.resumeId;
      slot.profileId = turn.providerId ?? slot.profileId;
      slot.resolvedProvider = undefined;

      // A live follow-up still being delivered may yet be refused and rejoin
      // the queue ahead of the messages sent after it: let it settle before
      // the next of those starts (#1063). With nothing queued the slot ends
      // as before; a delivery may outlive its turn.
      if (!turn.cancelled && turn.queue.length > 0) await settleDeliveries(turn);
      if (!turn.cancelled && turn.queue[0]?.edits?.size) await settleEdits(host, turn);
      if (!turn.cancelled) next = dequeueRequest(turn);
      // Its result is out: a late answer dropped meanwhile may give its question back (#6497).
      host.coordinator.requestEnded(turn);
    }
  } catch (error) {
    // A host stop is recorded before any cancel and is never a timeout (#4565).
    const stopped = hostStopOf(turn);
    activeLifecycle?.finish(
      stopped
        ? "error"
        : turn.cancelled
          ? "cancelled"
          : turn.abortController?.signal.aborted
            ? "timeout"
            : "error",
      stopped ? HOST_STOP_REASONS[stopped] : error instanceof Error ? error.message : String(error),
    );
    throw error;
  } finally {
    collectQueuedLifecycles([next, ...turn.queue]);
    closeSessionSlot(slot, next);
    await settleLifecycles();
  }
}

/** Queue sizes are only ever reported to a human, so one decimal of MB is plenty. */
function formatMb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * How long a slot waits for its live follow-ups' deliveries before it starts
 * the next queued turn anyway. A backend settles a delivery as it takes the
 * message, so this only bounds one that never settles.
 */
export const FOLLOW_UP_SETTLE_MS = 5_000;

async function settleDeliveries(turn: RunningTurn): Promise<void> {
  if (!turn.deliveries?.size) return;
  // A cancel aborts the slot's controller; it must not wait out the bound.
  const { signal } = turn.abortController;
  if (signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, FOLLOW_UP_SETTLE_MS);
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([Promise.allSettled([...turn.deliveries]), bound]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Wait while an open edit holds the slot's next follow-up (#6571), so the
 * agent never takes a text its reader is still changing. The wait ends with
 * the edit, with the hold's own deadline, or when something else comes first
 * in the queue; the clients are told what it waits for and until when.
 *
 * The slot stays open meanwhile, so a message sent now queues behind the held
 * one, and a cancel ends the wait as it ends a turn. Nothing here is the last
 * turn's: that one is over, whether or not its abort was signalled.
 */
async function settleEdits(host: WsHost, turn: RunningTurn): Promise<void> {
  const { coordinator } = host;
  let told = false;
  try {
    while (!turn.cancelled) {
      // The request before is over: whoever waits only for that goes on (#6497).
      coordinator.requestEnded(turn);
      const until = heldUntil(turn.queue[0], Date.now());
      if (until === undefined) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const looked = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, until - Date.now());
        turn.recheckHold = resolve;
      });
      if (!told) {
        told = true;
        coordinator.queueChanged(turn.sessionId);
      }
      await looked;
      clearTimeout(timer);
    }
  } finally {
    turn.recheckHold = undefined;
    // A forgotten edit's hold ran out: nothing else has said that the wait is over.
    if (told && !turn.cancelled && turn.queue[0]?.edits?.size)
      coordinator.queueChanged(turn.sessionId);
  }
}

/**
 * Made apart from `queueFollowUp`: a function made there would hold the queued
 * message, and the slot keeps its lifecycle after the message was deleted.
 */
const activityPump = (host: WsHost) => () => host.activity!.stream.pump();

/** Apply the same queue budgets during routing and during a running turn. */
function queueFollowUp(
  host: WsHost,
  ws: WSContext,
  sessionId: string,
  /** A running turn or a session start: its principal's account is told (#4594). */
  slot: { queue: QueuedFollowUp[]; principalId: string },
  entry: QueuedFollowUp,
): boolean {
  const parked = queuedBytes(slot);
  const incoming = queuedFollowUpBytes(entry);
  // A single message can never exceed the budget on its own: the frame cap
  // is 12 MB and a message's attachments are capped well below that, so an
  // empty queue always has room and this cannot wedge.
  const overBudget = parked + incoming > QUEUE_MAX_BYTES;
  const overDepth = slot.queue.length >= MAX_SESSION_QUEUE;

  if (overBudget || overDepth) {
    host.sendMessage(
      ws,
      // Session-scoped only: the rejected message would have become a
      // FUTURE turn in this slot, not the one currently running.
      withSessionId(
        {
          type: "error",
          code: "SESSION_QUEUE_FULL",
          ...(entry.requestId ? { requestId: entry.requestId } : {}),
          message: overBudget
            ? `This session's queue is full (${formatMb(parked)} of ${formatMb(QUEUE_MAX_BYTES)}; this message needs ${formatMb(incoming)}). Wait for it to catch up.`
            : `This session's queue is full (${MAX_SESSION_QUEUE} messages). Wait for it to catch up.`,
        },
        sessionId,
      ),
    );
    // The entry never joins a queue, so nothing else will ever release its
    // lease: a refused follow-up would otherwise hold its principal
    // discoverable forever and the registry would never empty.
    entry.work?.settle("refused", { reason: "This session's queue is full." });
    entry.releaseAuthorization();
    return false;
  }

  // Queue it as the session's next turn; report queued immediately.
  try {
    host.catalog.clearRetryRequest?.(sessionId);
  } catch (err) {
    entry.releaseAuthorization();
    throw err;
  }
  // At the end, as the host received them. Only a refused live follow-up goes
  // back to the head, wherever a later message has been moved since (#6569): it
  // was handed over when nothing was queued. One sent before it and refused as
  // well stays ahead of it, with all that is in front of that one, unless its
  // reader has moved it (#1063).
  const place = entry.refusedFollowUp
    ? slot.queue.findLastIndex(
        (queued) => !queued.moved && (queued.sendOrder ?? 0) < (entry.sendOrder ?? 0),
      ) + 1
    : slot.queue.length;
  // Accepted: it takes the session's next revision before it joins the
  // queue. One that rejoins ahead of others takes none: the latest acceptance
  // is the last one's, and recovery must keep answering for it (#964).
  if (place === slot.queue.length) {
    const revision = acceptRequest(
      host,
      sessionId,
      entry.requestId,
      host.catalog.getStoredBackendId(sessionId),
    );
    if (revision !== undefined) entry.revision = revision;
  }
  entry.followUpId = crypto.randomUUID();
  entry.queuedAt = Date.now();
  if (host.activity && !entry.lifecycle) {
    entry.lifecycleTurnId = crypto.randomUUID();
    entry.lifecycle = createTurnLifecycle(
      host.activity.store,
      entry.lifecycleTurnId,
      sessionId,
      entry.queuedAt,
      activityPump(host),
      undefined,
      entry.principalId,
      { buildRevision: host.activity.buildRevision, queuedAt: entry.queuedAt },
    );
    const release = entry.releaseAuthorization;
    entry.releaseAuthorization = () => {
      entry.lifecycle?.finish("cancelled", "Removed from the queue before completion");
      release();
    };
  }
  if (entry.lifecycle) SLOT_LIFECYCLES.get(slot)?.add(entry.lifecycle);
  slot.queue.splice(place, 0, entry);
  const total = parked + incoming;
  // Accepted, but heavy enough that the sender should know before they hit
  // the wall — every queued byte is held in this process until its turn runs.
  const detail =
    total >= QUEUE_WARN_BYTES
      ? `Queue is holding ${formatMb(total)} across ${slot.queue.length} messages (limit ${formatMb(QUEUE_MAX_BYTES)}).`
      : undefined;
  if (detail) {
    host.log.emit({
      severityText: "WARN",
      body: "session follow-up queue is heavy",
      attributes: {
        "session.id": sessionId,
        size: formatMb(total),
        queued: slot.queue.length,
      },
    });
  }
  host.sendToTurnAudience(
    slot.principalId,
    withSessionId(
      {
        type: "status",
        status: "queued",
        ...(entry.requestId ? { requestId: entry.requestId } : {}),
        ...(detail ? { detail } : {}),
      },
      sessionId,
    ),
  );
  host.coordinator.queueChanged(sessionId);
  host.labels?.followUpQueued(sessionId, entry);
  // Queued is accepted: the sent revision of its draft is consumed now.
  acceptDraft(
    host,
    {
      draftRef: entry.draftRef,
      sessionId,
      resumed: true,
      requestId: entry.requestId,
      principalId: entry.principalId,
      ...(entry.attachmentFiles ? { attachmentFiles: entry.attachmentFiles } : {}),
    },
    refuseQueued(host, ws, sessionId, entry),
  );
  return true;
}

/**
 * What becomes of a queued follow-up that is not accepted after all: it leaves
 * the queue with the reason, and its sender is told as for any refused
 * message. One whose turn is already being prepared is refused there, by
 * `requireUnchangedPhotoSets`.
 */
const refuseQueued =
  (host: WsHost, ws: WSContext, sessionId: string, entry: QueuedFollowUp) =>
  ({ message }: PhotoSetChanged): void => {
    if ("refused" in host.coordinator.takeFollowUp(sessionId, entry.followUpId!)) return;
    entry.releaseAuthorization();
    host.coordinator.queueChanged(sessionId, { dropped: { entries: [entry], reason: message } });
    acceptQueueEnd(host, sessionId, entry.revision);
    host.sendMessage(ws, {
      type: "error",
      code: "ATTACHMENT_REJECTED",
      sessionId,
      ...(entry.requestId ? { requestId: entry.requestId } : {}),
      message,
    });
  };

/** Dispatch a chat_message: follow-up to a running session, or a new session. */
export async function handleChatMessage(
  host: WsHost,
  ws: WSContext,
  msg: {
    authorization: AuthorizationContext;
    shareId?: string;
    text: string;
    sessionId?: string;
    historyOwnerId?: string;
    attachments: ChatImageAttachment[];
    files?: import("@schlessera/brain-ui-sdk/protocol").SharedFileMeta[];
    attachmentFiles?: import("../attachments/context.js").MessageAttachment[];
    providerId?: string;
    /** Only a new conversation chooses its speed (#4310). */
    outputSpeed?: import("@schlessera/brain-ui-sdk/protocol").OutputSpeed;
    client?: ClientEnvironment;
    source?: MessageSource;
    thinkingLevel?: ThinkingLevel;
    requestId?: string;
    draftId?: string;
    profileDraftId?: string;
    /** Only present when the host stores drafts (#979). */
    draftRef?: SentDraftRef;
    localExchanges?: LocalExchange[];
    replayPrompt?: string;
    isRetry?: boolean;
    /**
     * When the host received the message (#5713). A retry passes its retained
     * request's stored time and is absent when none was stored; any other
     * message defaults to now.
     */
    sentAt?: number;
    /** A Retry-on destination's first message (#5692); only on a new conversation. */
    retried?: { offset: number; sentAt?: number };
    handoffHooks?: HandoffHooks;
    /** Host-orchestrated work (#957); always queues as its own turn. */
    work?: HostWork;
    /**
     * Runs as a turn of its own, never joined natively to a running turn: a
     * late answer to a deferred question (#5691), which the turn that asked
     * could no longer act on.
     */
    ownTurn?: boolean;
    /** The late answer this message carries, told whether it reached the backend (#6497). */
    lateAnswer?: LateAnswer;
  },
): Promise<boolean> {
  const {
    authorization,
    text,
    attachments,
    files,
    attachmentFiles,
    sessionId,
    providerId: requestedProviderId,
    client,
    source,
    thinkingLevel,
    requestId,
    draftId,
    draftRef,
    localExchanges,
    work,
    lateAnswer,
  } = msg;
  const { coordinator } = host;
  // A chat outside the sender's account is answered as an unknown one: nothing is recorded, queued, delivered or
  // started in it (#5931).
  if (sessionId && !mayActOnSession(host, sessionId, authorization.principalId)) {
    host.sendMessage(ws, sessionNotFound(sessionId, requestId));
    work?.settle("refused", { reason: "This conversation is not available on this host." });
    return false;
  }
  const sendOrder = ++host.nextSendOrder;
  // A retry never stamps the retry time as its send time (#5713).
  const sentAt = msg.isRetry ? msg.sentAt : (msg.sentAt ?? Date.now());
  // Exchanges sent with a message to a session that already exists are
  // recorded like `local_exchange` frames: the prompt handed over next
  // carries them, whichever of the paths below hands it over.
  if (sessionId && localExchanges?.length) {
    for (const exchange of localExchanges) {
      // Recorded now, so the prompt handed over next takes it; answered once stored (#2850).
      void (
        host.catalog.recordLocalExchange?.(sessionId, exchange, false) ?? Promise.resolve(false)
      ).then((saved) =>
        host.sendMessage(ws, {
          type: "local_exchange_result",
          sessionId,
          exchangeId: exchange.id,
          saved,
          ...(saved ? {} : { reason: "The server could not store it." }),
        }),
      );
    }
  }
  const runningTurn = sessionId ? coordinator.bySession.get(sessionId) : undefined;

  const starting = sessionId ? coordinator.startingBySession.get(sessionId) : undefined;
  if (msg.shareId && (starting || runningTurn)) {
    host.sendMessage(ws, {
      type: "error",
      code: "SESSION_BUSY",
      ...(sessionId ? { sessionId } : {}),
      ...(requestId ? { requestId } : {}),
      message: "A share must acquire its own session/item ownership after this turn ends.",
    });
    return false;
  }
  if (starting && sessionId) {
    if (starting.cancelled) {
      host.sendMessage(ws, {
        type: "error",
        code: "SESSION_BUSY",
        sessionId,
        ...(requestId ? { requestId } : {}),
        message: "This session is cancelling. Wait before sending again.",
      });
      work?.settle("refused", { reason: "This session is cancelling." });
      return false;
    } else {
      return queueFollowUp(host, ws, sessionId, starting, {
        principalId: authorization.principalId,
        authorization,
        text,
        attachments,
        ...(files?.length ? { files } : {}),
        ...(attachmentFiles?.length ? { attachmentFiles } : {}),
        ...(client ? { client } : {}),
        ...(sentAt !== undefined ? { sentAt } : {}),
        ...(source ? { source } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(requestId ? { requestId } : {}),
        ...(draftRef ? { draftRef } : {}),
        ...(work ? { work } : {}),
        ...(lateAnswer ? { lateAnswer } : {}),
        releaseAuthorization: leaseFor(authorization, work, lateAnswer, sendOrder),
        sendOrder,
      });
    }
  }

  if (runningTurn && sessionId) {
    const backend = runningTurn.backend;
    // Built only when it is queued: the lease retains the principal.
    const followUpEntry = (): QueuedFollowUp => ({
      principalId: authorization.principalId,
      authorization,
      text,
      attachments,
      ...(files?.length ? { files } : {}),
      ...(attachmentFiles?.length ? { attachmentFiles } : {}),
      ...(client ? { client } : {}),
      ...(sentAt !== undefined ? { sentAt } : {}),
      ...(source ? { source } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(requestId ? { requestId } : {}),
      ...(draftRef ? { draftRef } : {}),
      ...(work ? { work } : {}),
      ...(lateAnswer ? { lateAnswer } : {}),
      releaseAuthorization: leaseFor(authorization, work, lateAnswer, sendOrder),
      sendOrder,
    });
    // Inject natively only into a turn that has not streamed its result yet,
    // and never ahead of older messages queued during routing. Host work never
    // joins a running turn, and nothing joins a running host-work turn: each
    // needs its own turn identity to correlate its result (and keep its own
    // posture), and a follow-up would merge two requests (#957).
    // Only into a turn the backend already holds, too: `backendStarted` is set as
    // the turn is handed to startTurn and cleared once that returns. Before
    // then the slot is still resolving billing, failure history or native storage,
    // a resumed or dequeued turn included, and the backend has no turn to
    // inject into, so the message queues as the next turn instead (#1063).
    if (
      backend.capabilities.followUp &&
      backend.followUp &&
      runningTurn.backendStarted === true &&
      runningTurn.lastResult === null &&
      runningTurn.queue.length === 0 &&
      thinkingLevel === undefined &&
      requestId === undefined &&
      draftRef === undefined &&
      work === undefined &&
      runningTurn.work === undefined &&
      msg.ownTurn !== true &&
      // A turn with a deferrable question may end refusing every tool: a
      // message sent now starts the next turn instead (#5691).
      runningTurn.deferredTurnId !== runningTurn.turnId
    ) {
      // Inject into the running turn; frames flow through its bridge. The
      // device snapshot is deliberately not forwarded: a follow-up joins a
      // turn whose system prompt was already built and cannot be revised.
      host.catalog.clearRetryRequest?.(sessionId);
      runningTurn.retryRequest = undefined;
      runningTurn.retrySentAt = undefined;
      // Recorded at the hand-off, not when followUp() settles: a backend may
      // settle after its turn has ended and the recorder has finished. One the
      // backend refuses keeps this event, since its sender did write during
      // this turn, and then runs as its own turn below.
      runningTurn.recorder?.recordFollowUp(authorization.principalId);
      // Recorded before the hand-off: the running turn's own prompt was
      // recorded before its startTurn, so identical texts keep their order.
      host.catalog.recordMessageSource?.(sessionId, text, source ?? "typed", {
        turnId: runningTurn.turnId,
        files,
      });
      const exchanges = host.catalog.takePendingLocalExchanges?.(sessionId) ?? [];
      // Never carries attachments: they need a draftRef, which never joins natively.
      const prompt = withLocalContext(withChatFiles(text, files, attachmentFiles), exchanges);
      const deliveries = (runningTurn.deliveries ??= new Set());
      // The turn this follow-up joins: a later queued turn can take over the slot (and its principal) before a
      // delivery that outlives FOLLOW_UP_SETTLE_MS fails, and its failure is still this turn's (#4594 review F5).
      const joinedPrincipal = runningTurn.principalId,
        joinedTurnId = runningTurn.turnId;
      const delivery: Promise<void> = (async () => {
        const releaseFollowUp = authorization.retain();
        try {
          await backend.followUp!({ sessionId, prompt, attachments });
        } catch (err) {
          // The backend's turn can end before the host learns it has, for
          // example when its input closes while it holds a result. The
          // contract's "no running turn" refusal then means "run it next",
          // like any message sent between turns (#1063).
          const slot =
            err instanceof BackendRequestError
              ? (coordinator.startingBySession.get(sessionId) ??
                coordinator.bySession.get(sessionId))
              : undefined;
          // Not if its turn was cancelled meanwhile: that dropped everything
          // pending in it, and a slot that has replaced it belongs to a later
          // request.
          let failure: unknown = err;
          if (slot && !slot.cancelled && !runningTurn.cancelled) {
            try {
              queueFollowUp(host, ws, sessionId, slot, {
                ...followUpEntry(),
                refusedFollowUp: { exchanges },
              });
              return;
            } catch (queueErr) {
              // Nothing else would report it: this runs detached.
              failure = queueErr;
            }
          }
          const message = failure instanceof Error ? failure.message : String(failure);
          // The backend's refusal can repeat what the model read: in a chat that holds Google data, as the turn's
          // recorder knows it, the log keeps the code alone (#5612 item 28, review F4). The client is still told.
          const googleChat = runningTurn.recorder
            ? runningTurn.recorder.holdsGoogleData()
            : chatHoldsGoogleData(host, sessionId, {
                turnId: runningTurn.turnId,
                actor: "interactive",
              });
          host.reportTurnFailed("FOLLOWUP_FAILED", runningTurn, googleChat ? undefined : message);
          host.sendToTurnAudience(
            joinedPrincipal,
            withTurnScope(
              { type: "error", code: "FOLLOWUP_FAILED", message },
              runningTurn,
              joinedTurnId,
            ),
          );
        } finally {
          releaseFollowUp();
        }
      })();
      deliveries.add(delivery);
      void delivery.finally(() => deliveries.delete(delivery));
      return true;
    }
    return queueFollowUp(host, ws, sessionId, runningTurn, followUpEntry());
  }

  // New session (or resume of an idle one) — gated by the concurrency cap.
  const cap = host.maxConcurrentSessions();
  if (coordinator.activeRuns() >= cap) {
    host.sendMessage(ws, {
      type: "error",
      code: "SESSION_LIMIT",
      ...(requestId ? { requestId } : {}),
      message: `Too many concurrent sessions (max ${cap}). Wait for one to finish.`,
      ...(sessionId ? { sessionId } : {}),
    });
    work?.settle("refused", { reason: `Too many concurrent sessions (max ${cap}).` });
    msg.handoffHooks?.onSettled();
    return false;
  }

  let revision: number | undefined;
  if (sessionId) {
    host.catalog.clearRetryRequest?.(sessionId);
    // Accepted for a known session: it takes the next revision now, before
    // routing, so anything sent after it orders after it (#964).
    revision = acceptRequest(
      host,
      sessionId,
      requestId,
      host.catalog.getStoredBackendId(sessionId),
    );
    host.sendToTurnAudience(
      authorization.principalId,
      withSessionId(
        { type: "status", status: "thinking", ...(requestId ? { requestId } : {}) },
        sessionId,
      ),
    );
  }
  const running = runSession(host, {
    authorization,
    ...(msg.replayPrompt !== undefined ? { replayPrompt: msg.replayPrompt } : {}),
    ...(msg.isRetry ? { isRetry: true } : {}),
    text,
    ...(msg.shareId ? { shareId: msg.shareId } : {}),
    ...(msg.historyOwnerId && !sessionId ? { historyOwnerId: msg.historyOwnerId } : {}),
    sessionId,
    attachments,
    ...(files?.length ? { files } : {}),
    ...(attachmentFiles?.length ? { attachmentFiles } : {}),
    providerId: requestedProviderId,
    ...(msg.outputSpeed && !sessionId ? { outputSpeed: msg.outputSpeed } : {}),
    ...(client ? { client } : {}),
    ...(sentAt !== undefined ? { sentAt } : {}),
    ...(source ? { source } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(requestId ? { requestId } : {}),
    ...(draftId ? { draftId } : {}),
    ...(msg.profileDraftId ? { profileDraftId: msg.profileDraftId } : {}),
    ...(draftRef ? { draftRef } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(!sessionId && localExchanges?.length ? { localExchanges } : {}),
    ...(!sessionId && msg.handoffHooks ? { handoffHooks: msg.handoffHooks } : {}),
    // A Retry-on's first message, or a Retry of it (#5692).
    ...((!sessionId || msg.isRetry) && msg.retried ? { retried: msg.retried } : {}),
    ...(work ? { work } : {}),
    ...(lateAnswer ? { lateAnswer } : {}),
  });
  if (msg.historyOwnerId)
    void running.catch(() =>
      host.sendMessage(ws, {
        type: "error",
        code: "DIALOGUE_UNAVAILABLE",
        ...(requestId ? { requestId } : {}),
        message:
          "Retained conversation could not be adopted. Check task status before trying again.",
      }),
    );
  else void running;
  return true;
}

import { GOOGLE_CHAT_RUN_ERROR_REASON } from "../../activity/google-spans.js";
import { createTurnLifecycle } from "../../activity/turn-lifecycle.js";
import { chatHoldsGoogleData } from "../bridge-capabilities/turn-error.js";
import type { WsHost } from "../host.js";
import type { resolveTurnTarget } from "../routing.js";
import type { QueuedFollowUp, RunningTurn, StartingSession } from "../turns.js";
import { REVOKED_REASON } from "../turns.js";
import type { RunSessionInput, SessionSlot, TurnLifecycle } from "./types.js";
import { googleChatFailureReason } from "./outcome.js";
import { bindTurnRequest, releaseRevokedRequest, takeNextRequest } from "./turn-state.js";

/** Why a follow-up leaves when its session's slot ends without running it (#1002). */
export const SLOT_ENDED_REASON = "The session stopped before it ran.";

/**
 * Open a session start: messages that arrive while the slot routes queue on
 * it, and become the turn's queue once the slot is registered.
 */
export function beginSlotStart(host: WsHost, initial: RunSessionInput): StartingSession {
  const starting: StartingSession = {
    principalId: initial.authorization.principalId,
    queue: [],
    cancelled: false,
    ...(initial.requestId ? { requestId: initial.requestId } : {}),
    ...(initial.revision !== undefined ? { revision: initial.revision } : {}),
  };
  host.coordinator.beginStarting(initial.sessionId, starting);
  return starting;
}

/**
 * Routing failed before a turn was minted: report it with only the session
 * identity the client asked for, and settle everything queued behind it.
 *
 * Routing reads the backend (the session's backend and its profiles), so the
 * failure's text can be the backend's. In a chat that holds Google data the
 * host's own records keep only its code (the host log), its class from the
 * host's fixed list (the work receipts) or the fixed reason (Activity), never
 * its text, as a failed turn's do (#5612 item 51). The clients are still told.
 */
export function reportRoutingFailure(
  host: WsHost,
  initial: RunSessionInput,
  starting: StartingSession,
  err: unknown,
  initialLifecycle: TurnLifecycle | undefined,
): void {
  const message = err instanceof Error ? err.message : String(err);
  const googleChat = chatHoldsGoogleData(host, initial.sessionId);
  const settlement = googleChat
    ? { reason: googleChatFailureReason(err), googleChat: true }
    : { reason: message };
  initialLifecycle?.finish("error", googleChat ? GOOGLE_CHAT_RUN_ERROR_REASON : message);
  host.reportTurnFailed(
    "BACKEND_ERROR",
    { sessionId: initial.sessionId },
    googleChat ? undefined : message,
  );
  initial.work?.settle("error", settlement);
  // Messages queued behind this start have no runner now: settle their
  // work and release their leases instead of stranding them.
  for (const entry of starting.queue) entry.work?.settle("error", settlement);
  if (initial.sessionId) host.coordinator.dropStartingQueue(initial.sessionId, starting, message);
  else for (const entry of starting.queue.splice(0)) entry.releaseAuthorization();
  host.sendToTurnAudience(initial.authorization.principalId, {
    type: "error",
    code: "BACKEND_ERROR",
    message,
    ...(initial.sessionId ? { sessionId: initial.sessionId } : {}),
    ...(initial.requestId ? { requestId: initial.requestId } : {}),
  });
}

/**
 * Register a routed slot's turn, synchronously after its start ended so no
 * message can find the session neither starting nor running. Resolves
 * undefined when the slot ends before any turn: the start was cancelled,
 * the host is closing, or the principal was revoked.
 */
export function registerSessionSlot(
  host: WsHost,
  initial: RunSessionInput,
  starting: StartingSession,
  target: Awaited<ReturnType<typeof resolveTurnTarget>>,
  initialTurnId: string,
  /** A resume's stored speed, read while routing; this function does no fallible I/O (#4310). */
  storedOutputSpeed: import("@schlessera/brain-ui-sdk/protocol").OutputSpeed | null = null,
): SessionSlot | undefined {
  const { coordinator } = host;
  if (starting.cancelled || host.closing) {
    for (const entry of starting.queue.splice(0)) entry.releaseAuthorization();
    return undefined;
  }
  if (!initial.authorization.valid) {
    if (initial.sessionId)
      coordinator.dropStartingQueue(initial.sessionId, starting, REVOKED_REASON);
    else for (const entry of starting.queue.splice(0)) entry.releaseAuthorization();
    return undefined;
  }

  const { backend, profileId } = target;
  if (target.droppedPin) {
    host.log.emit({
      severityText: "WARN",
      body: "pinned profile unavailable; running on the default profile",
      attributes: { "session.id": initial.sessionId, profile: target.droppedPin },
    });
    host.sendToTurnAudience(initial.authorization.principalId, {
      type: "status",
      status: "thinking",
      turnId: initialTurnId,
      ...(initial.requestId ? { requestId: initial.requestId } : {}),
      detail: `Pinned model "${target.droppedPin}" is unavailable — running on the default.`,
      ...(initial.sessionId ? { sessionId: initial.sessionId } : {}),
    });
  }
  const turn: RunningTurn = {
    principalId: initial.authorization.principalId,
    authorization: initial.authorization,
    sessionId: initial.sessionId ?? null,
    turnId: initialTurnId,
    // Only meaningful when the client had no session id to send.
    draftId: initial.sessionId ? null : (initial.draftId ?? null),
    providerId: profileId ?? null,
    // A new session takes its requested speed (standard when absent); a
    // resume keeps the speed it started with, whatever the client sends.
    outputSpeed: initial.sessionId ? storedOutputSpeed : (initial.outputSpeed ?? "standard"),
    backend,
    abortController: new AbortController(),
    timeoutHandle: setTimeout(() => {}, 0),
    queue: starting.queue,
    pendingCancellationPrincipalIds: [],
    cancelled: false,
    lastResult: null,
  };
  turn.shareId = initial.shareId;
  clearTimeout(turn.timeoutHandle);
  coordinator.registerTurn(turn);
  return {
    host,
    initial,
    turn,
    backend,
    firstTurnId: turn.turnId,
    profileId,
    ...(target.provider ? { resolvedProvider: target.provider } : {}),
    resumeId: initial.sessionId,
    draftExchanges: initial.sessionId ? [] : (initial.localExchanges ?? []),
    releaseActive: undefined,
  };
}

/**
 * The slot's first request, as a queue entry whose lease settles its work.
 * Its revision is the start's, which can be newer than the one it was sent
 * with (`acceptQueueEnd`).
 */
export function firstRequest(
  initial: RunSessionInput,
  { revision }: Pick<StartingSession, "revision">,
): QueuedFollowUp {
  return {
    principalId: initial.authorization.principalId,
    authorization: initial.authorization,
    text: initial.text,
    attachments: initial.attachments,
    ...(initial.files?.length ? { files: initial.files } : {}),
    ...(initial.attachmentFiles?.length ? { attachmentFiles: initial.attachmentFiles } : {}),
    ...(initial.client ? { client: initial.client } : {}),
    ...(initial.sentAt !== undefined ? { sentAt: initial.sentAt } : {}),
    ...(initial.retried ? { retried: initial.retried } : {}),
    ...(initial.source ? { source: initial.source } : {}),
    ...(initial.thinkingLevel !== undefined ? { thinkingLevel: initial.thinkingLevel } : {}),
    ...(initial.requestId ? { requestId: initial.requestId } : {}),
    ...(initial.draftRef ? { draftRef: initial.draftRef } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(initial.work ? { work: initial.work } : {}),
    ...(initial.lateAnswer ? { lateAnswer: initial.lateAnswer } : {}),
    releaseAuthorization: () => {
      initial.work?.settle("cancelled", { reason: "The session ended before this request ran" });
      initial.lateAnswer?.lost();
    },
  };
}

/**
 * A turn's lifecycle, or none when it cannot be created: it only describes the
 * turn, so a clock or store that throws never refuses one or strands the
 * authorization its caller has just retained (#4422). It holds only these
 * strings: a callback made beside a queued message would keep the message after
 * it was deleted.
 */
export function startLifecycle(
  host: WsHost,
  turn: {
    turnId: string;
    sessionId: string | null;
    principalId: string;
    queuedAt?: number | undefined;
  },
): TurnLifecycle | undefined {
  const { activity } = host;
  if (!activity) return undefined;
  try {
    return createTurnLifecycle(
      activity.store,
      turn.turnId,
      turn.sessionId,
      turn.queuedAt ?? Date.now(),
      () => activity.stream.pump(),
      undefined,
      turn.principalId,
      { buildRevision: activity.buildRevision, queuedAt: turn.queuedAt },
    );
  } catch (error) {
    try {
      host.log.emit({
        severityText: "WARN",
        body: "turn lifecycle could not be created; the turn runs without one",
        attributes: { "turn.id": turn.turnId, error: String(error) },
      });
    } catch {
      /* diagnostic only */
    }
    return undefined;
  }
}

/**
 * The lifecycle a request's turn reports on: the slot's own for its first
 * turn, the one the queue created for a follow-up, or a new one.
 */
export function requestLifecycle(
  slot: SessionSlot,
  current: QueuedFollowUp,
  initialLifecycle: TurnLifecycle | undefined,
): TurnLifecycle | undefined {
  const { host, turn } = slot;
  if (turn.turnId === slot.firstTurnId) return initialLifecycle;
  return (
    current.lifecycle ??
    startLifecycle(host, {
      turnId: turn.turnId,
      sessionId: turn.sessionId,
      principalId: current.principalId,
      queuedAt: current.queuedAt,
    })
  );
}

/**
 * Bind the slot to the request it now holds; recovery reads it as queued
 * until its turn is handed to the backend (#964). A request whose principal
 * is no longer valid is released instead, and the slot moves on.
 */
export function bindRequest(
  slot: SessionSlot,
  current: QueuedFollowUp,
  lifecycle: TurnLifecycle | undefined,
): "bound" | "revoked" {
  const { host, turn } = slot;
  bindTurnRequest(turn, current);
  if (!turn.authorization.valid) {
    lifecycle?.finish("cancelled", REVOKED_REASON);
    releaseActive(slot);
    host.budgets?.end(turn.turnId);
    releaseRevokedRequest(turn);
    return "revoked";
  }
  return "bound";
}

/** Release the running request's queue lease, once. */
export function releaseActive(slot: SessionSlot): void {
  slot.releaseActive!();
  slot.releaseActive = undefined;
}

/**
 * Take the next queued follow-up. It stays pending, as `handingOver`, until
 * its turn reaches the backend (#1002).
 */
export function dequeueRequest(turn: RunningTurn): QueuedFollowUp | null {
  const entry = turn.queue.shift() ?? null;
  takeNextRequest(turn, entry);
  return entry;
}

/** A handed-over entry that will not run leaves the pending list with why. */
export function dropHandedOver(slot: SessionSlot, entry: QueuedFollowUp, reason: string): void {
  const { turn } = slot;
  if (turn.handingOver !== entry) return;
  turn.handingOver = undefined;
  slot.host.coordinator.queueChanged(turn.sessionId, { dropped: { entries: [entry], reason } });
}

/**
 * End the slot. Whatever is still pending will never run in it: every lease
 * is released, the pending list learns why, and the turn leaves the
 * coordinator with its pending requests drained.
 */
export function closeSessionSlot(slot: SessionSlot, next: QueuedFollowUp | null): void {
  const {
    host: { coordinator },
    turn,
  } = slot;
  slot.releaseActive?.();
  next?.releaseAuthorization();
  // A handed-over entry's lease is `next`'s or the active one, both released above.
  const unstarted = turn.handingOver;
  turn.handingOver = undefined;
  const queued = turn.queue.splice(0);
  for (const entry of queued) entry.releaseAuthorization();
  coordinator.queueChanged(turn.sessionId, {
    dropped: { entries: unstarted ? [unstarted, ...queued] : queued, reason: SLOT_ENDED_REASON },
  });
  coordinator.unregisterTurn(turn);
  coordinator.drainPendingForTurn(turn, "Session ended");
}

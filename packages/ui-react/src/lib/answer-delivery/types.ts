/**
 * Answer delivery for the four ask tools (#910): the shapes shared by the
 * queue, its storage, the tab coordination and the cards.
 *
 * The policy these encode was ruled on the issue and is not this code's to
 * change: Recovery B (automatic retry of explicitly submitted answers only),
 * Compatibility B (receipt-capable peers required), Lifetime B (persisted on
 * this device through reload), Liveness B (15/5 s) and Queue A (16 answers,
 * 16 MiB, 24 hours). See docs/decisions/answer-delivery.md.
 */
import type {
  AskUserAnnotation,
  AskUserFormAnswers,
  ClientMessage,
  ServerAskAnswerReceipt,
} from "@schlessera/brain-ui-sdk/protocol";

/** What the user submitted, in the shape of its kind. Immutable once queued. */
export type AnswerPayload =
  | {
      kind: "ask_user";
      answers: Record<string, string>;
      annotations?: Record<string, AskUserAnnotation>;
      /** Taken from the composer (D38 §1), not chosen on the card. */
      typed?: boolean;
    }
  | { kind: "ask_user_list"; answers: Record<string, string>; notes?: Record<string, string> }
  | { kind: "ask_user_rank"; order: string[]; unchanged: boolean }
  | { kind: "ask_user_form"; answers: AskUserFormAnswers; visibleNodes: string[] };

/** Queue A: at most this many submitted answers wait per device and principal. */
export const MAX_QUEUED_ANSWERS = 16;
/** Queue A: at most this many UTF-8 bytes of serialized queued answers. */
export const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
/** Queue A: automatic replay stops this long after the original Submit. */
export const MAX_REPLAY_AGE_MS = 24 * 60 * 60 * 1000;
/** Queue A: how long to wait for a receipt before checking again. */
export const RECEIPT_WATCHDOG_MS = 5_000;

/**
 * One submitted answer as it is persisted. `submissionId` is minted once, at
 * Submit, and every retry reuses it; `submittedAt` never moves, so neither a
 * reload nor a retry resets the 24-hour bound.
 */
export interface QueuedAnswer {
  v: 1;
  submissionId: string;
  /** The principal it was submitted as (`server_hello.principalKey`). */
  principalKey: string;
  requestId: string;
  sessionId: string | null;
  /** The request's turn, when known; learned from the host otherwise. */
  turnId: string | null;
  payload: AnswerPayload;
  submittedAt: number;
  /**
   * It has been handed to an open socket at least once, so the host may have
   * it. From then on it can only be resolved by a receipt, never edited.
   */
  sent: boolean;
}

export type ClosedReason = NonNullable<ServerAskAnswerReceipt["reason"]>;

/**
 * Where one submitted answer stands, as the card shows it. The tags and the
 * transitions between them are the approved design's §2–§3:
 *
 * - `saving` — being written to this device before anything else happens.
 * - `queued` — saved, never sent; it sends itself once the host is back.
 * - `awaiting` — sent (possibly more than once); no receipt yet.
 * - `answered` — the host's receipt says it took this answer.
 * - `closed` — the host says the question will not take it.
 * - `expired` — 24 hours passed without a receipt; replay stopped.
 * - `cancelled` — the user stopped it before it was ever sent.
 * - `update` — this app or the host cannot do receipts.
 * - `tooLong` / `invalid` — the host would refuse the frame before issuing a receipt.
 * - `full` — 16 answers or 16 MiB are already waiting; this one was not admitted.
 * - `notSaved` — this device could not store it, so it was not sent either.
 * - `signedOut` — the principal changed or signed out before it was confirmed.
 */
export type DeliveryState =
  | "saving"
  | "queued"
  | "awaiting"
  | "answered"
  | "closed"
  | "expired"
  | "cancelled"
  | "update"
  | "tooLong"
  | "invalid"
  | "full"
  | "notSaved"
  | "signedOut";

export interface AnswerDelivery {
  requestId: string;
  submissionId: string;
  sessionId: string | null;
  state: DeliveryState;
  payload: AnswerPayload;
  submittedAt: number;
  /** When the host (or the local bound) settled it. */
  settledAt?: number;
  reason?: ClosedReason;
  /** On `tooLong`: longest answer as it would appear on the wire, in UTF-16 units. */
  answerLength?: number;
  /** On `full`: which budget refused it. */
  full?: "count" | "bytes";
  /** On `cancelled`: the host confirmed the question is still waiting. */
  editable?: boolean;
  /** Another tab owns this submission; this one only shows it. */
  mirror?: boolean;
  /** This tab just submitted it: the card moves focus to its status. */
  focus?: boolean;
  /**
   * `Send as message` already sent this answer as a new chat message
   * (#3356): it is offered once, so a repeated tap cannot send it twice.
   */
  sentAsMessage?: boolean;
}

/** Internal card binding, from the submission already held by the queue.
 * A later turn can reuse a settled request id. Older cards can still
 * learn their turn from the host after submitting. */
export type BoundDelivery = AnswerDelivery & { turnId?: string | null };

type Deliveries = Record<string, BoundDelivery>;
type Binding = Pick<BoundDelivery, "requestId" | "sessionId" | "turnId">;

// An unbound submission can still learn its turn from the host. Only
// distinct known turns, or distinct sessions, prove separate requests.
export function sameRequest(a: Binding, b: Binding) {
  return (
    a.requestId === b.requestId &&
    a.sessionId === b.sessionId &&
    (!a.turnId || !b.turnId || a.turnId === b.turnId)
  );
}

export function deliveryFor(deliveries: Deliveries, binding: Binding): BoundDelivery | undefined {
  const latest = deliveries[binding.requestId];
  if (latest && sameRequest(latest, binding)) return latest;
  return Object.values(deliveries).find((d) => sameRequest(d, binding));
}

/** The usual slot is the request id. Retain the previous occurrence on
 * reuse, so its late receipt, cancellation or tab message updates only it.
 * Always match the binding, even if a request id spells a storage key. */
export function withDelivery(
  deliveries: Deliveries,
  requestId: string,
  delivery: BoundDelivery,
): Deliveries {
  const previous = deliveryFor(deliveries, delivery);
  if (previous && deliveries[requestId] !== previous) {
    const key = deliveryKey(deliveries, previous);
    return { ...deliveries, [key]: delivery };
  }
  if (!previous && Object.hasOwn(deliveries, requestId)) {
    const other = deliveries[requestId]!;
    let key = JSON.stringify([other.sessionId, other.turnId, other.requestId]);
    while (Object.hasOwn(deliveries, key)) key += "_";
    return { ...deliveries, [key]: other, [requestId]: delivery };
  }
  return { ...deliveries, [requestId]: delivery };
}

export function deliveryKey(deliveries: Deliveries, delivery: BoundDelivery) {
  return Object.keys(deliveries).find((key) => deliveries[key] === delivery)!;
}

/** States in which the card keeps its editable form, because nothing was admitted. */
export function isRefusedAdmission(state: DeliveryState): boolean {
  return state === "tooLong" || state === "invalid" || state === "full" || state === "notSaved";
}

/** UTF-8 bytes of the serialized record: what Queue A's byte budget counts. */
export function queuedBytes(item: QueuedAnswer): number {
  return new TextEncoder().encode(JSON.stringify(item)).length;
}

/** The answer frame for one queued item, with its full binding. */
export function answerFrame(
  item: Pick<QueuedAnswer, "requestId" | "sessionId" | "submissionId" | "payload"> & {
    turnId: string;
  },
): ClientMessage {
  const binding = {
    requestId: item.requestId,
    submissionId: item.submissionId,
    turnId: item.turnId,
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
  };
  const p = item.payload;
  switch (p.kind) {
    case "ask_user":
      return {
        type: "ask_user_response",
        ...binding,
        answers: p.answers,
        ...(p.annotations ? { annotations: p.annotations } : {}),
      };
    case "ask_user_list":
      return {
        type: "ask_user_list_response",
        ...binding,
        answers: p.answers,
        ...(p.notes ? { notes: p.notes } : {}),
      };
    case "ask_user_rank":
      return { type: "ask_user_rank_response", ...binding, order: p.order, unchanged: p.unchanged };
    case "ask_user_form":
      return { type: "ask_user_form_response", ...binding, answers: p.answers };
  }
}

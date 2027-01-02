/**
 * The answer queue (#910): every submitted ask answer goes through here, from
 * Submit to the host's receipt.
 *
 * The rule it exists to keep is the one the old code broke: a card says an
 * answer was answered only when the host says so. Local `send()` success is
 * "awaiting", and a socket that is gone is "queued". Everything in between is
 * the approved state machine (docs/decisions/answer-delivery.md):
 *
 *   Submit ─► tooLong / invalid (edit before resubmitting)
 *          └► saving ─┬─► queued ──(host back, status: pending)──► awaiting
 *                     ├─► awaiting ──(receipt: accepted)──► answered
 *                     ├─► full / notSaved (nothing admitted; card stays editable)
 *                     └─► update (a peer cannot do receipts)
 *   awaiting ──(5 s, no receipt)──► ask again, same submission
 *   queued/awaiting ──(receipt: closed)──► closed;  (24 h)──► expired
 *   queued ──(Cancel sending)──► cancelled;  principal change ──► signedOut
 *
 * Only an explicitly submitted answer is ever queued, and it is replayed only
 * for its original principal, session, turn and request. A replay always asks
 * the host for the request's status first; the answer goes out again only
 * while the host says the request is still waiting.
 */
import type { ClientMessage, ServerAskAnswerReceipt } from "@schlessera/brain-ui-sdk/protocol";
import type { StoreApi } from "zustand/vanilla";
import type { ChatState } from "../../stores/chat-state.js";
import { MAX_ANSWER_CHARS } from "@schlessera/brain-ui-sdk/internal/client";
import { parseQueuedAnswer, validAnswerFrame } from "./parse.js";
import { currentAsk } from "../ask-exchanges.js";
import { visibleTimeout } from "../visible-timeout.js";
import type { AnswerStorage } from "./storage.js";
import type { TabCoordinator, TabMessage } from "./tabs.js";
import {
  answerFrame,
  deliveryFor,
  deliveryKey,
  sameRequest,
  type BoundDelivery,
  isRefusedAdmission,
  MAX_QUEUED_ANSWERS,
  MAX_QUEUED_BYTES,
  MAX_REPLAY_AGE_MS,
  queuedBytes,
  RECEIPT_WATCHDOG_MS,
  type AnswerDelivery,
  type AnswerPayload,
  type QueuedAnswer,
} from "./types.js";

/** What the queue needs from the connection. */
interface DeliveryTransport {
  /** Send on the open socket; false when there is none. */
  send(message: ClientMessage): boolean;
  /** Connected, and the host's hello (or its absence) is known. */
  ready(): boolean;
  /** The host advertised `askReceipts`. */
  supportsReceipts(): boolean;
  /** This connection's `server_hello.principalKey`. */
  principalKey(): string | null;
  /** Probe the socket; replace it if it does not answer. */
  checkLiveness(): void;
}

export interface SubmitAnswer {
  requestId: string;
  sessionId: string | null;
  turnId?: string;
  payload: AnswerPayload;
  /** Move focus to the card's status (design §6). Off for a composer answer. */
  focus?: boolean;
}

/** A private, frozen copy of an answer: what is checked is what is kept, stored
 * and sent, whatever the caller does with its own object meanwhile. Undefined
 * for a payload that cannot be copied, which could not be stored either. */
function frozenPayload(payload: AnswerPayload): AnswerPayload | undefined {
  const freeze = <T>(value: T): T => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      Object.values(value).forEach(freeze);
    }
    return value;
  };
  try {
    return freeze(structuredClone(payload));
  } catch {
    return undefined;
  }
}

interface AnswerDeliveryOptions {
  deletions?: import("../../root.js").BrainUiServices["stores"]["deletions"];
  chat: StoreApi<ChatState>;
  /** null: this page cannot store answers, so it cannot queue them either. */
  storage: AnswerStorage | null;
  /** null: a single tab, which owns everything it knows. */
  tabs: TabCoordinator | null;
  transport: DeliveryTransport;
  /** A gated root returns null until verified. Only standalone pages may
   * return undefined to restore their saved login while offline. */
  activePrincipal?: () => string | null | undefined;
  /** A stored record failed validation and was dropped. */
  onCorruptRecord?: () => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
}

interface Entry {
  item: QueuedAnswer;
  owned: boolean;
  letGo?: () => void;
  stopWatchdog?: () => void;
  expiry?: unknown;
  /** Waiting for a status reply before (re)sending. */
  checking?: boolean;
  /** Persisting sent/turnId before transmitting: prevent duplicate concurrent sends. */
  sending?: boolean;
  /** A pending receipt arrived while send() was in flight; retry if it does not transmit. */
  pendingSend?: { learnedTurnId?: string };
  /** Cancel sending is removing it: nothing more may go out. */
  cancelling?: boolean;
  /** Settled, cancelled, or signed out (distinct from dispose()): must never be rolled back into storage. */
  removed?: boolean;
}

export function createAnswerDelivery(options: AnswerDeliveryOptions) {
  const { chat, transport } = options;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const newId = options.newId ?? (() => crypto.randomUUID());
  let storage = options.storage;
  const tabs = options.tabs;
  const login = () => {
    const key = options.activePrincipal?.();
    return key === undefined ? principal : key;
  };
  /** The login a new answer belongs to. */
  const submitter = () =>
    options.activePrincipal ? login() : (transport.principalKey() ?? principal);
  const admitted = (key: string) => !options.activePrincipal || login() === key;

  const blocked = (id: string | null) =>
    !!id && (options.deletions?.hidden(id) || options.deletions?.getState().validating.has(id));
  // An inconclusive read retains only identities. Never replay a payload
  // from a snapshot taken before another tab could settle or cancel it.
  const deferred = new Map<string, { sessionId: string; principalKey: string }>();
  function defer(item: QueuedAnswer) {
    if (item.sessionId && !entries.has(item.submissionId))
      deferred.set(item.submissionId, {
        sessionId: item.sessionId,
        principalKey: item.principalKey,
      });
  }
  const entries = new Map<string, Entry>();
  // The Web Lock may be granted before the owner's final broadcast. Keep
  // authority only for the exact mirror still on screen, never a new answer.
  const awaitingRemoval = new WeakMap<AnswerDelivery, { principalKey: string; epoch: number }>();
  /** Cancelled submissions still owed a status reply (Cancel sending). */
  const cancelled = new Map<string, QueuedAnswer>();
  /** Answers refused admission, by request: `Try again` resubmits them, and a login change ends them. */
  const refused = new Map<string, SubmitAnswer>();
  /** Requests with a Submit in flight, so a second tap is not a second answer. */
  const saving = new Set<SubmitAnswer>();
  const refusalKey = ({
    requestId,
    sessionId,
    turnId,
  }: Pick<BoundDelivery, "requestId" | "sessionId" | "turnId">) =>
    JSON.stringify([sessionId, turnId, requestId]);
  // A failed admission has no queue row to recover. Keep its existing
  // saving card until a positive check can return the refusal to the
  // original caller, or retirement or a login change ends the attempt.
  const waiting = new Map<SubmitAnswer, () => void>();
  function releaseAdmissions(sessionId?: string) {
    for (const [input, resume] of waiting)
      if (!sessionId || input.sessionId === sessionId) {
        waiting.delete(input);
        resume();
      }
  }
  // An admission can span a principal change and even a return to the
  // original login. Storage restoration has a separate logout boundary.
  let admissionLogin = 0;
  let principal: string | null = null;
  /**
   * The login the latest hello proved, once this tab has recorded it as the
   * device's newest under the admission lock. Null until then.
   */
  let claimed: string | null = null;
  // The last login a hello proved here. It outlives `claimed`, so a tab that
  // may no longer clear the device still knows which answers are its own.
  let proved: string | null = null;
  // The device's newest login when this page began, then the one it recorded.
  // Another value later means that another tab has signed in since, also for a
  // tab that never got a hello. Undefined: could not be read.
  let newestSeen: string | null | undefined;
  const began = storage
    ? storage.getPrincipalKey().then(
        (key) => {
          if (newestSeen === undefined) newestSeen = key;
        },
        () => {},
      )
    : null;
  /** This tab's login was signed out, here or by another tab. Until the next hello. */
  let ended = false;
  let disposed = false;
  let started: Promise<void> | null = null;
  /** start() has finished, so a Submit need not wait for it. */
  let loaded = false;
  /** A logout invalidates outstanding storage and replay work. */
  let epoch = 0;
  /** The last restore could not read storage; try again on reconnect. */
  let restoreFailed = false;

  // ---------------------------------------------------------------- views

  /**
   * A chat that is being checked is masked and is given no answer. A card it
   * already holds still learns how its own submission stands, because nothing
   * repeats an outcome later. That card keeps its own payload.
   */
  function update(delivery: BoundDelivery): void {
    const card = Object.values(chat.getState().deliveries).find(
      (d) => d.submissionId === delivery.submissionId && sameRequest(d, delivery),
    );
    if (card)
      chat.getState().setDelivery(delivery.requestId, {
        ...delivery,
        turnId: delivery.turnId ?? card.turnId,
        payload: card.payload,
      });
  }

  function show(delivery: BoundDelivery, broadcast: boolean): void {
    if (disposed) return;
    if (blocked(delivery.sessionId)) return update(delivery);
    chat.getState().setDelivery(delivery.requestId, delivery);
    if (broadcast)
      tabs?.post({ type: "delivery", delivery: { ...delivery, focus: false, mirror: false } });
  }

  function viewOf(entry: Entry, patch: Partial<AnswerDelivery> = {}): BoundDelivery {
    const { item } = entry;
    const current = deliveryFor(chat.getState().deliveries, item);
    return {
      requestId: item.requestId,
      submissionId: item.submissionId,
      sessionId: item.sessionId,
      turnId: item.turnId,
      state: item.sent ? "awaiting" : "queued",
      payload: item.payload,
      submittedAt: item.submittedAt,
      ...(entry.owned ? {} : { mirror: true }),
      ...(current?.submissionId === item.submissionId && current.focus ? { focus: true } : {}),
      ...patch,
    };
  }

  /** Put the submitted answer into the transcript's exchange, read-only. */
  function applyToExchange(item: QueuedAnswer): void {
    if (disposed) return;
    const state = chat.getState();
    const key = item.sessionId;
    const buffer = key === null ? state.draft : state.buffers[key];
    const turn = buffer && currentAsk(buffer, item.requestId).turnId;
    if (item.turnId && turn && item.turnId !== turn) return;
    const p = item.payload;
    switch (p.kind) {
      case "ask_user":
        state.submitAskUserAnswers(key, item.requestId, p.answers, p.annotations, p.typed);
        break;
      case "ask_user_list":
        state.submitAskUserListAnswers(key, item.requestId, p.answers, p.notes);
        break;
      case "ask_user_rank":
        state.submitAskUserRankOrder(key, item.requestId, p.order, p.unchanged);
        break;
      case "ask_user_form":
        state.submitAskUserFormAnswers(key, item.requestId, p.answers, p.visibleNodes);
        break;
    }
  }

  // ---------------------------------------------------------------- lifecycle

  function track(item: QueuedAnswer, owned: boolean): Entry {
    const entry: Entry = { item, owned };
    entries.set(item.submissionId, entry);
    const remaining = item.submittedAt + MAX_REPLAY_AGE_MS - now();
    entry.expiry = setTimer(() => expire(item.submissionId), Math.max(0, remaining));
    return entry;
  }

  function claim(entry: Entry): void {
    if (!tabs) {
      entry.owned = true;
      return;
    }
    const id = entry.item.submissionId;
    entry.letGo = tabs.claim(id, () => takeOver(id));
  }

  /** This tab now owns a submission another tab may have been driving. */
  async function takeOver(submissionId: string): Promise<void> {
    const entry = entries.get(submissionId);
    if (!entry || disposed) {
      entry?.letGo?.();
      return;
    }
    const readIn = epoch;
    if (tabs && storage) {
      // The previous owner may have settled or rolled back an unsent write
      // under the admission lock just before letting go.
      const store = storage;
      let fresh: QueuedAnswer | null = null;
      try {
        for (const raw of await exclusive(() => store.load())) {
          const parsed = parseQueuedAnswer(raw);
          if (parsed?.submissionId === submissionId) fresh = parsed;
        }
      } catch {
        fresh = entry.item;
      }
      if (disposed || epoch !== readIn) return;
      // A removed broadcast can forget this entry while storage is reading.
      // A newer entry with the same id does not authorize this continuation.
      if (entries.get(submissionId) !== entry) return;
      if (!fresh) {
        const mirror = deliveryFor(chat.getState().deliveries, entry.item);
        if (
          mirror?.mirror &&
          mirror.submissionId === submissionId &&
          admitted(entry.item.principalKey)
        )
          awaitingRemoval.set(mirror, { principalKey: entry.item.principalKey, epoch });
        entry.removed = true;
        forget(entry);
        return;
      }
      if (
        !admitted(fresh.principalKey) ||
        fresh.principalKey !== entry.item.principalKey ||
        !sameRequest(fresh, entry.item)
      ) {
        forget(entry);
        return;
      }
      entry.item = fresh;
    }
    entry.owned = true;
    if (overdue(entry)) return;
    show(viewOf(entry, { mirror: undefined }), true);
    replay(entry);
  }

  function forget(entry: Entry): void {
    entry.stopWatchdog?.();
    clearTimer(entry.expiry);
    entries.delete(entry.item.submissionId);
    entry.letGo?.();
  }

  /** The submission's journey is over: remove it everywhere and show the outcome. */
  function settle(entry: Entry, patch: Partial<AnswerDelivery>): void {
    entry.removed = true;
    forget(entry);
    void storage?.remove(entry.item.submissionId).catch(() => {});
    const delivery = viewOf(entry, { settledAt: now(), ...patch, mirror: undefined });
    show(delivery, false);
    tabs?.post({
      type: "removed",
      submissionId: entry.item.submissionId,
      requestId: entry.item.requestId,
      delivery: { ...delivery, focus: false },
    });
  }

  function expire(submissionId: string): void {
    const entry = entries.get(submissionId);
    if (!entry || !entry.owned) return;
    settle(entry, { state: "expired" });
  }

  // ---------------------------------------------------------------- sending

  function armWatchdog(entry: Entry): void {
    entry.stopWatchdog?.();
    // The 24-hour expiry stays absolute. A missed receipt check runs once
    // on foreground return, retaining this submission and its original age.
    entry.stopWatchdog = visibleTimeout(
      () => {
        if (!entries.has(entry.item.submissionId) || !entry.owned) return;
        // No receipt in 5 s: prove the socket, then ask where it stands. The
        // same submission, never a new one, and never assumed rejected.
        transport.checkLiveness();
        if (transport.ready()) askStatus(entry);
        else armWatchdog(entry);
      },
      RECEIPT_WATCHDOG_MS,
      (run, ms) => {
        const timer = setTimer(run, ms);
        return () => clearTimer(timer);
      },
    );
  }

  function askStatus(entry: Entry): void {
    if (entry.cancelling || blocked(entry.item.sessionId) || overdue(entry)) return;
    const { item } = entry;
    entry.checking = true;
    const sent = transport.send({
      type: "ask_answer_status",
      requestId: item.requestId,
      submissionId: item.submissionId,
      ...(item.sessionId ? { sessionId: item.sessionId } : {}),
    });
    if (sent) armWatchdog(entry);
  }

  /**
   * Past the 24-hour replay bound? Checked wherever an answer could leave, not
   * only by the expiry timer: a page that was frozen past the deadline runs
   * its reconnect before the overdue timer fires.
   */
  function overdue(entry: Entry): boolean {
    if (now() - entry.item.submittedAt < MAX_REPLAY_AGE_MS) return false;
    if (entry.owned) settle(entry, { state: "expired" });
    return true;
  }

  /** Can this tab talk to the host about receipts at all? Shows why not. */
  function usable(entry: Entry): boolean {
    if (blocked(entry.item.sessionId)) return false;
    if (disposed || entry.cancelling) return false;
    if (overdue(entry)) return false;
    if (!transport.ready()) {
      show(viewOf(entry), true);
      return false;
    }
    if (!transport.supportsReceipts()) {
      show(viewOf(entry, { state: "update" }), true);
      return false;
    }
    if (transport.principalKey() !== entry.item.principalKey) {
      // Another principal holds this connection: this answer can never be
      // sent on it, and must not wait for one that can.
      if (entry.owned) settle(entry, { state: "signedOut" });
      return false;
    }
    return true;
  }

  /** First delivery of a fresh Submit. */
  async function deliver(entry: Entry): Promise<void> {
    if (!entry.owned || !usable(entry)) return;
    if (!entry.item.turnId) {
      // A card rebuilt from history may not know its turn yet: the host's
      // status reply names it.
      show(viewOf(entry), true);
      askStatus(entry);
      return;
    }
    await send(entry);
  }

  /** A queued or unconfirmed submission, after a reconnect or a takeover: status first. */
  function replay(entry: Entry): void {
    if (!entry.owned || !usable(entry)) return;
    show(viewOf(entry), true);
    askStatus(entry);
  }

  async function send(entry: Entry, learnedTurnId?: string): Promise<void> {
    if (entry.cancelling || blocked(entry.item.sessionId) || overdue(entry)) return;
    if (entry.sending) {
      entry.pendingSend = { learnedTurnId: learnedTurnId ?? entry.pendingSend?.learnedTurnId };
      return;
    }
    const item = entry.item;
    const turnId = item.turnId ?? learnedTurnId ?? null;
    if (!turnId) return;
    const needsTurnId = !item.turnId && Boolean(learnedTurnId);
    const needsSent = !item.sent;
    const submissionId = item.submissionId;
    const sentIn = epoch;

    const transmit = (nextItem: QueuedAnswer): void => {
      entry.pendingSend = undefined;
      entry.item = nextItem;
      if (needsTurnId || needsSent) tabs?.post({ type: "item", item: entry.item });
      const ok = transport.send(answerFrame({ ...entry.item, turnId }));
      entry.checking = false;
      show(viewOf(entry), true);
      if (ok) armWatchdog(entry);
    };

    if (needsTurnId || needsSent) {
      // Recorded before it leaves: from here on it may be delivered, so a reload
      // cannot offer Cancel on an answer that already left this device (#5144).
      // Run under the admission lock so cancel()/logout() serialize behind this
      // write and cannot leave a resurrected record. If this durability update
      // fails (e.g. quota exhaustion), fall through to transmit the already-
      // admitted answer rather than stranding it (proportionate containment).
      const updated: QueuedAnswer = { ...item, turnId, sent: true };
      const store = storage;
      if (store) {
        let transmitted = false;
        let callbackRan = false;
        let lockFailed = false;
        entry.sending = true;
        entry.pendingSend = undefined;
        try {
          await exclusive(async () => {
            callbackRan = true;
            const transportUsable = () =>
              transport.ready() &&
              transport.supportsReceipts() &&
              transport.principalKey() === entry.item.principalKey;
            const live = () =>
              !disposed &&
              epoch === sentIn &&
              !blocked(item.sessionId) &&
              entries.get(submissionId) === entry &&
              entry.owned &&
              !entry.cancelling &&
              now() - entry.item.submittedAt < MAX_REPLAY_AGE_MS &&
              transportUsable();
            const wasRemoved = () =>
              Boolean(entry.removed) ||
              (!disposed && (epoch !== sentIn || entries.get(submissionId) !== entry));
            // Re-check liveness and transport usability inside the lock so an
            // entry settled, cancelled, expired, signed out, or disconnected
            // while waiting for exclusive() is never marked sent or resurrected.
            if (!live()) return;
            let persisted = false;
            try {
              await store.put(updated);
              persisted = true;
            } catch {
              // Durability update failed (e.g. quota exhaustion): fall through
              // to transmit if still live (proportionate containment).
            }
            if (wasRemoved()) {
              // settle(), logout(), or a cross-tab removal forgot this entry
              // while put() was in flight (even if dispose() also ran before
              // put() resolved): delete the just-written record before
              // releasing the lock so it cannot stay resurrected.
              if (persisted) await store.remove(submissionId).catch(() => {});
              return;
            }
            if (!live()) {
              // Cancelled, disposed, expired, or disconnected while put() was
              // in flight: nothing will be transmitted, so restore sent: false
              // before releasing the lock so Cancel sending stays honest on
              // reload, takeover, or a failed cancel() removal. If settle() or
              // logout() ran while rollback put() was in flight, delete the
              // record immediately so rollback cannot resurrect it.
              if (persisted && needsSent) {
                await store.put(item).catch(() => {});
                if (wasRemoved()) await store.remove(submissionId).catch(() => {});
              }
              return;
            }
            // Still live with zero awaits between this check and transport.send:
            // commit in-memory state and transmit immediately.
            transmitted = true;
            transmit(updated);
          }).catch(() => {
            lockFailed = true;
          });
        } finally {
          entry.sending = false;
        }
        const retry = ((e: Entry) => e.pendingSend)(entry);
        entry.pendingSend = undefined;
        const stillOwned =
          !disposed &&
          epoch === sentIn &&
          entries.get(submissionId) === entry &&
          entry.owned &&
          !entry.cancelling;
        if (!transmitted && !callbackRan && lockFailed && stillOwned && usable(entry)) {
          transmit(updated);
          return;
        }
        if (retry && stillOwned && usable(entry)) {
          await send(entry, retry.learnedTurnId);
          return;
        }
        if (!transmitted && stillOwned) {
          usable(entry);
        }
        return;
      }
      if (
        disposed ||
        epoch !== sentIn ||
        entries.get(submissionId) !== entry ||
        !entry.owned ||
        entry.cancelling ||
        !usable(entry)
      ) {
        return;
      }
      transmit(updated);
      return;
    }

    if (disposed || !entry.owned || entry.cancelling || !usable(entry)) {
      return;
    }
    transmit(entry.item);
  }

  /**
   * Is the login this tab proved still the last one proved on this device?
   * Another tab may have signed in since. Call under the admission lock, which
   * also covers every write of the stored key.
   */
  async function newestLogin(store: AnswerStorage): Promise<boolean> {
    if (!claimed || login() !== claimed) return false;
    try {
      return (await store.getPrincipalKey()) === claimed;
    } catch {
      return false;
    }
  }

  /**
   * Offline: may an answer still wait for this tab's login to come back? Not
   * once that login was signed out, or another tab signed in after it. The
   * next socket then carries another login, so the answer could never be sent.
   */
  async function mayWait(store: AnswerStorage, key: string): Promise<boolean> {
    await began;
    const newest = await store.getPrincipalKey();
    return !ended && (newest === key || newest === newestSeen);
  }

  // Under the admission lock, drop the records of other logins without
  // claiming, displaying or broadcasting them (#910: a login change clears the
  // old queue). Only the newest login may drop unexpired ones, so a tab still
  // on an older login cannot delete what the new one saved. Expired records can
  // never be sent, and any login may drop those. `admitting` is the login a new
  // answer is for, whose own expired records make room for it.
  async function loadHeld(store: AnswerStorage, admitting?: string): Promise<unknown[]> {
    const held: unknown[] = [];
    const newest = await newestLogin(store);
    for (const raw of await store.load()) {
      const item = parseQueuedAnswer(raw);
      const expired = !!item && now() - item.submittedAt >= MAX_REPLAY_AGE_MS;
      if (
        item &&
        !disposed &&
        (admitting === item.principalKey
          ? expired
          : login() && !admitted(item.principalKey) && ((newest && login() === claimed) || expired))
      ) {
        try {
          await store.remove(item.submissionId);
          deferred.delete(item.submissionId);
          continue;
        } catch {
          // A failed deletion still consumes space. Retry on the next load.
        }
      }
      held.push(raw);
    }
    return held;
  }

  /** A hello proved `key`: record it as the newest login and clear the others. */
  async function claimDevice(store: AnswerStorage, key: string): Promise<void> {
    const provedIn = epoch;
    claimed = null;
    await exclusive(async () => {
      if (disposed || epoch !== provedIn || principal !== key || login() !== key) return;
      await store.setPrincipalKey(key);
      if (disposed || epoch !== provedIn || principal !== key) return;
      claimed = newestSeen = key;
      await loadHeld(store);
    }).catch(() => {
      // Without the record there is no authority to clear. The next hello retries.
    });
  }

  // ---------------------------------------------------------------- inputs

  /**
   * Admit one explicitly submitted answer. Resolves `admitted` once it is
   * stored and on its way, `refused` when it was not (invalid frame, Full, Not saved, or a
   * host without receipts and nowhere to keep it), and `ignored` for a repeat
   * of an answer already in flight.
   */
  async function submit(input: SubmitAnswer): Promise<"admitted" | "refused" | "ignored"> {
    if (disposed) return "ignored";
    const admittedIn = admissionLogin;
    const copied = frozenPayload(input.payload);
    const copyable = !input.payload || !!copied;
    input = { ...input, payload: copied ?? input.payload };
    // With no socket and no known login there is nothing to restore first. The
    // answer goes on to be refused in view, and is never stored or sent.
    const unknown = options.activePrincipal?.() === null && !transport.ready();
    if (!loaded && !unknown) await start();
    if (disposed || admittedIn !== admissionLogin) return "ignored";
    const { requestId } = input;
    if (blocked(input.sessionId)) return "ignored";
    if ([...saving].some((candidate) => sameRequest(candidate, input))) return "ignored";
    const existing = deliveryFor(chat.getState().deliveries, input);
    // One submission per request while one may still arrive. A refused
    // admission is not a submission, so it may be tried again.
    if (
      existing &&
      !isRefusedAdmission(existing.state) &&
      existing.state !== "cancelled" &&
      existing.state !== "update"
    )
      return "ignored";
    if ([...entries.values()].some((entry) => sameRequest(entry.item, input))) return "ignored";
    refused.delete(refusalKey(input));
    const focus = input.focus !== false;
    const view = (
      state: "full" | "notSaved" | "update" | "invalid" | "tooLong",
      details: Pick<AnswerDelivery, "full" | "answerLength"> = {},
    ) => {
      if (blocked(input.sessionId)) return "ignored" as const;
      if (disposed || admissionLogin !== admittedIn) return "refused" as const;
      // Each of them, so that a login change can end its card.
      refused.set(refusalKey(input), input);
      chat.getState().setDelivery(requestId, {
        requestId,
        submissionId: "",
        sessionId: input.sessionId,
        turnId: input.turnId,
        state,
        payload: input.payload,
        submittedAt: now(),
        ...details,
        focus,
      });
      return "refused" as const;
    };
    if (!copyable) return view("invalid");
    // A parse error has no correlated receipt. Retrying such a frame
    // while the request is pending could never deliver the answer.
    const valid = validAnswerFrame(input);
    // The reviewed editor counts UTF-16 units. Zod's string maximum
    // counts code points, so an emoji can cross the editor limit first.
    if (input.payload?.kind === "ask_user") {
      const { answers } = input.payload;
      // JavaScript callers may supply a malformed map even when the frame
      // failed validation. Only strings have an editor length to report.
      if (!answers || typeof answers !== "object" || Array.isArray(answers)) return view("invalid");
      let length = 0;
      for (const value of Object.values(answers)) {
        if (typeof value !== "string") return view("invalid");
        length = Math.max(length, value.length);
      }
      if (length > MAX_ANSWER_CHARS) return view("tooLong", { answerLength: length });
    }
    if (!valid) return view("invalid");
    const key = submitter();
    // A host known not to do receipts cannot take this answer now. Kept on
    // the device it survives `Reload app` (and replays, status first, once
    // the host is updated); with nowhere to keep it, say Update needed
    // rather than Not saved, which would point at the wrong fix.
    if (transport.ready() && !transport.supportsReceipts() && (!storage || !key))
      return view("update");
    if (!storage || !key) return view("notSaved");
    const store = storage;

    const current = () => {
      if (disposed || admissionLogin !== admittedIn) return false;
      const now = submitter();
      // While the page is being locked no login is active, yet the answer is
      // still the one that was submitted, and is saved like the rest of the work.
      return now === key || (now === null && !!options.activePrincipal);
    };
    saving.add(input);
    chat.getState().setDelivery(requestId, {
      requestId,
      submissionId: "",
      sessionId: input.sessionId,
      turnId: input.turnId,
      state: "saving",
      payload: input.payload,
      submittedAt: now(),
      focus,
    });
    let item: QueuedAnswer;
    // Admission is decided and committed under one lock shared by every tab,
    // against what the device actually holds, so two Submits at once (here
    // or in another tab) cannot both take the last place.
    const outcome = await exclusive(async () => {
      // Every stored record counts, valid or not: a budget is about what the
      // device holds, and an unreadable record is still held until removed.
      let held: unknown[];
      try {
        if (!transport.ready() && !(await mayWait(store, key))) return "notSaved" as const;
        held = await loadHeld(store, key);
      } catch {
        return "notSaved" as const;
      }
      if (!current()) return "changed" as const;
      if (held.length >= MAX_QUEUED_ANSWERS) return "count" as const;
      item = {
        v: 1,
        submissionId: newId(),
        principalKey: key,
        requestId,
        sessionId: input.sessionId,
        turnId: input.turnId ?? null,
        payload: input.payload,
        submittedAt: now(),
        sent: false,
      };
      const used = held.reduce((n: number, h) => n + queuedBytes(h as QueuedAnswer), 0);
      if (used + queuedBytes(item) > MAX_QUEUED_BYTES) return "bytes" as const;
      try {
        await store.put(item);
        // A hello can queue a restore behind this write. Roll back under
        // the same lock before even a returning login can read the row.
        if (!current()) {
          await store.remove(item.submissionId);
          return "changed" as const;
        }
      } catch {
        return "notSaved" as const;
      }
      return "saved" as const;
      // A lock that fails, say: whatever it was came before the write.
    }).catch(() => "notSaved" as const);
    if (outcome !== "saved" && outcome !== "changed") {
      const session = input.sessionId;
      while (current() && session && blocked(session) && !options.deletions?.known(session))
        await new Promise<void>((resume) => waiting.set(input, resume));
    }
    saving.delete(input);
    if (outcome === "changed" || !current()) {
      if (outcome === "saved")
        await exclusive(() => store.remove(item!.submissionId)).catch(() => {});
      return "refused";
    }
    if (outcome !== "saved") {
      const card = deliveryFor(chat.getState().deliveries, input);
      if (card?.state !== "saving" || card.payload !== input.payload) return "ignored";
    }
    if (outcome === "notSaved") return view("notSaved");
    if (outcome === "count" || outcome === "bytes") return view("full", { full: outcome });
    const saved = item!;
    if (saved.sessionId && options.deletions?.known(saved.sessionId)) {
      await exclusive(() => store.remove(saved.submissionId)).catch(() => {});
      return "ignored";
    }
    // A check began while this was stored. The card still showing this Submit
    // takes its submission now: until the check passes nothing is sent, yet a
    // login change, an expiry or another tab can still end it. A chat that
    // shows something else keeps it, and gets this answer after the check.
    const checked = blocked(saved.sessionId);
    if (checked) {
      const card = deliveryFor(chat.getState().deliveries, input);
      if (card?.submissionId !== "" || card.payload !== input.payload) {
        defer(saved);
        return "admitted";
      }
    }
    chat.getState().setDelivery(requestId, {
      requestId,
      submissionId: saved.submissionId,
      sessionId: saved.sessionId,
      turnId: saved.turnId,
      state: "saving",
      payload: saved.payload,
      submittedAt: saved.submittedAt,
      focus,
    });
    const entry = track(saved, false);
    applyToExchange(saved);
    if (!tabs) {
      entry.owned = true;
      await deliver(entry);
      return "admitted";
    }
    // Claimed BEFORE the other tabs hear of it, so this tab is first in line
    // for its own submission and the lock is granted to it at once.
    entry.letGo = tabs.claim(saved.submissionId, () => {
      entry.owned = true;
      // Held back by a check, it asks where it stands before it goes out, also
      // when the lock arrives only after that check has passed.
      if (checked) replay(entry);
      else void deliver(entry);
    });
    tabs.post({ type: "item", item: saved });
    return "admitted";
  }

  /** Run `fn` alone: across tabs when they coordinate, in this tab otherwise. */
  let localTurn: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (tabs) return tabs.exclusive("admission", fn);
    const run = localTurn.then(fn, fn);
    localTurn = run.catch(() => {});
    return run;
  }

  function receipt(frame: ServerAskAnswerReceipt): void {
    const pendingCancel = cancelled.get(frame.submissionId);
    if (pendingCancel) {
      cancelled.delete(frame.submissionId);
      const current = deliveryFor(chat.getState().deliveries, pendingCancel);
      if (!current || current.submissionId !== frame.submissionId) return;
      // Cancelling cannot undo an answer the host already took.
      if (frame.state === "accepted")
        show({ ...current, state: "answered", settledAt: now() }, false);
      else show({ ...current, state: "cancelled", editable: frame.state === "pending" }, false);
      return;
    }
    const entry = entries.get(frame.submissionId);
    if (!entry || !entry.owned || entry.item.requestId !== frame.requestId) return;
    entry.stopWatchdog?.();
    if (frame.state === "accepted") {
      settle(entry, { state: "answered" });
      return;
    }
    if (frame.state === "closed") {
      settle(entry, { state: "closed", reason: frame.reason ?? "not_recognized" });
      return;
    }
    // pending: the host is still waiting and does not have this submission.
    // Learn the binding if the card did not know it; never move it.
    const item = entry.item;
    if (item.sessionId && frame.sessionId && frame.sessionId !== item.sessionId) {
      settle(entry, { state: "closed", reason: "refused" });
      return;
    }
    let learnedTurnId: string | undefined;
    if (!item.turnId && frame.turnId) {
      learnedTurnId = frame.turnId;
    } else if (item.turnId && frame.turnId && frame.turnId !== item.turnId) {
      settle(entry, { state: "closed", reason: "refused" });
      return;
    }
    void send(entry, learnedTurnId);
  }

  // These actions come from the question in view. Another chat, or a
  // previous use of its id, can still have an independent queue entry.
  function displayed(requestId: string) {
    const { activeSessionId: sessionId, buffers, draft, deliveries } = chat.getState();
    const buffer = sessionId === null ? draft : buffers[sessionId];
    const turnId = buffer && currentAsk(buffer, requestId).turnId;
    return deliveryFor(deliveries, { requestId, sessionId, turnId });
  }

  /**
   * `Cancel sending`: only for an answer that never left this device. The
   * card reads Cancelled only once the record is gone from storage; a
   * deletion that fails leaves it queued, because a reload would otherwise
   * replay an answer the user was told was stopped.
   */
  async function cancel(requestId: string): Promise<void> {
    const id = displayed(requestId)?.submissionId;
    const entry = id ? entries.get(id) : undefined;
    if (!entry || !entry.owned || entry.item.sent || entry.cancelling) return;
    const cancelledIn = epoch;
    entry.cancelling = true;
    entry.stopWatchdog?.();
    try {
      const store = storage;
      if (store) await exclusive(() => store.remove(entry.item.submissionId));
    } catch {
      if (disposed || epoch !== cancelledIn || entries.get(entry.item.submissionId) !== entry)
        return;
      entry.cancelling = false;
      replay(entry);
      return;
    }
    if (disposed || epoch !== cancelledIn || entries.get(entry.item.submissionId) !== entry) return;
    entry.removed = true;
    forget(entry);
    cancelled.set(entry.item.submissionId, entry.item);
    const delivery = viewOf(entry, { state: "cancelled", settledAt: now(), mirror: undefined });
    show(delivery, false);
    tabs?.post({
      type: "removed",
      submissionId: entry.item.submissionId,
      requestId,
      delivery: { ...delivery, focus: false },
    });
    // Ask whether the question is still open, so Edit is offered honestly.
    if (transport.ready() && transport.supportsReceipts()) {
      transport.send({
        type: "ask_answer_status",
        requestId,
        submissionId: entry.item.submissionId,
        ...(entry.item.sessionId ? { sessionId: entry.item.sessionId } : {}),
      });
    }
  }

  /** `Edit` on a cancelled answer the host confirmed is still wanted. */
  function edit(requestId: string): void {
    const current = displayed(requestId);
    if (current?.state !== "cancelled" || !current.editable) return;
    chat.getState().reopenAskExchange(current.sessionId, requestId);
    chat.getState().setDelivery(deliveryKey(chat.getState().deliveries, current), null);
  }

  /** The question was dismissed: an answer that was never admitted goes with it. */
  function dismissed(requestId: string): void {
    const current = displayed(requestId);
    if (current && isRefusedAdmission(current.state)) {
      refused.delete(refusalKey(current));
      chat.getState().setDelivery(deliveryKey(chat.getState().deliveries, current), null);
    }
  }

  /** `Try again` after Full or Not saved. */
  async function retry(requestId: string): Promise<void> {
    const current = displayed(requestId);
    // Only these two take the same answer again. The others need an edit or an update first.
    if (!current || (current.state !== "full" && current.state !== "notSaved")) return;
    const input = refused.get(refusalKey(current));
    if (!input || blocked(input.sessionId) || current.payload !== input.payload) return;
    chat.getState().setDelivery(deliveryKey(chat.getState().deliveries, current), null);
    await submit(input);
  }

  function signOut(entry: Entry): void {
    settle(entry, { state: "signedOut" });
  }

  /** In-flight and refused submissions have no queue entry yet. End only
   * their own visible cards and remove the old login's permission to retry. */
  function endAdmissions() {
    admissionLogin++;
    releaseAdmissions();
    const pending = [...saving, ...refused.values()];
    saving.clear();
    refused.clear();
    for (const input of pending) {
      const card = deliveryFor(chat.getState().deliveries, input);
      if (card?.submissionId === "" && card.payload === input.payload)
        chat.getState().setDelivery(input.requestId, {
          ...card,
          state: "signedOut",
          settledAt: now(),
        });
    }
  }

  /**
   * Logout: no principal may replay what another submitted. `device` says the
   * browser's own login ended, so everything goes. Without it only this tab's
   * login did, and a newer login in another tab keeps its answers. `login` is
   * the login the page check verified, for a tab whose socket never opened.
   */
  async function logout(device: boolean = true, login?: string): Promise<void> {
    ended = true;
    epoch++;
    endAdmissions();
    deferred.clear();
    for (const entry of [...entries.values()]) signOut(entry);
    cancelled.clear();
    principal = claimed = null;
    if (device) tabs?.post({ type: "cleared" });
    try {
      // Under the admission lock: a Submit already writing either finishes
      // first and is cleared here, or sees the new login and takes it back.
      const store = storage;
      if (store)
        await exclusive(async () => {
          if (device) return store.clear();
          await began;
          // With no known login, a new record since the page began is not ours.
          // With nothing to compare at all, clear, as a sign-out must.
          const mine = proved ?? login ?? newestSeen;
          if (mine === undefined || (await store.getPrincipalKey()) === mine) {
            tabs?.post({ type: "cleared" });
            return store.clear();
          }
          for (const raw of await store.load()) {
            const item = parseQueuedAnswer(raw);
            if (item?.principalKey === mine) await store.remove(item.submissionId);
          }
        });
    } catch {
      // The next hello will refuse any survivor whose principal differs.
    }
  }

  /** The connection is up and its hello known: revalidate, then replay. */
  function connected(): void {
    if (disposed) return;
    let revalidate = false;
    const key = transport.principalKey();
    if (key) {
      for (const entry of [...entries.values()]) {
        if (entry.item.principalKey !== key) signOut(entry);
      }
      if (principal !== key) {
        // The offline pass may have skipped this login's rows, even if it
        // is still awaiting a different login's lifecycle check.
        revalidate = !!options.deletions && (loaded || principal !== null);
        if (principal) endAdmissions();
        for (const [id, item] of deferred) if (item.principalKey !== key) deferred.delete(id);
      }
      principal = proved = key;
      ended = false;
      // On every hello, even for a known login: another tab may have signed in
      // between, and the cookie of the newest hello decides.
      if (storage) void claimDevice(storage, key);
    }
    if (restoreFailed && loaded) {
      restoreFailed = false;
      started = null;
      loaded = false;
      // A successful restore replays what it finds, as at startup.
      void start();
    } else if (revalidate) void restore();
    for (const entry of entries.values()) replay(entry);
    // A cancel made offline still owes the user an honest Edit: ask now.
    if (!transport.supportsReceipts()) return;
    for (const item of cancelled.values()) {
      if (item.principalKey !== key) continue;
      transport.send({
        type: "ask_answer_status",
        requestId: item.requestId,
        submissionId: item.submissionId,
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
      });
    }
  }

  /** The socket went away: what was awaiting stays awaiting; nothing is retried blind. */
  function disconnected(): void {
    for (const entry of entries.values()) entry.stopWatchdog?.();
  }

  function onTabMessage(message: TabMessage): void {
    if (disposed || (options.activePrincipal && !login())) return;
    if (message.type === "removed") deferred.delete(message.submissionId);
    // Before a hello, or during its chat's check, another tab may only update
    // a card this one already holds.
    const mirror = (delivery: BoundDelivery) => {
      const card = { ...delivery, mirror: true, focus: false };
      if (delivery.sessionId && (options.deletions?.awaitingHello() || blocked(delivery.sessionId)))
        update(card);
      else chat.getState().setDelivery(delivery.requestId, card);
    };
    switch (message.type) {
      case "item": {
        const item = parseQueuedAnswer(message.item);
        if (!item || !admitted(item.principalKey) || (principal && item.principalKey !== principal))
          return;
        if (item.sessionId && options.deletions?.known(item.sessionId)) return;
        const known = entries.get(item.submissionId);
        if (known) {
          if (
            !known.owned &&
            sameRequest(known.item, item) &&
            known.item.principalKey === item.principalKey
          )
            known.item = item;
          return;
        }
        if (item.sessionId && options.deletions?.awaitingHello()) {
          defer(item);
          void options.deletions.validate([item.sessionId], "restore");
          return;
        }
        if (blocked(item.sessionId)) {
          defer(item);
          return;
        }
        const entry = track(item, false);
        applyToExchange(item);
        show(viewOf(entry), false);
        claim(entry);
        return;
      }
      case "delivery": {
        const id = message.delivery.submissionId;
        const entry = entries.get(id);
        if (
          entry?.owned ||
          (entry && !sameRequest(entry.item, message.delivery)) ||
          ((options.activePrincipal || options.deletions) &&
            (!entry || !admitted(entry.item.principalKey)))
        )
          return;
        mirror(message.delivery);
        return;
      }
      case "removed": {
        const entry = entries.get(message.submissionId);
        const current = Object.values(chat.getState().deliveries).find(
          (d) => d.submissionId === message.submissionId && d.requestId === message.requestId,
        );
        const proof = current && awaitingRemoval.get(current);
        if (
          entry?.owned ||
          (entry &&
            (entry.item.requestId !== message.requestId || !admitted(entry.item.principalKey)))
        )
          return;
        if (!entry && (!proof || proof.epoch !== epoch || !admitted(proof.principalKey))) return;
        if (
          message.delivery &&
          (message.delivery.requestId !== message.requestId ||
            message.delivery.submissionId !== message.submissionId ||
            !current ||
            !sameRequest(message.delivery, current))
        )
          return;
        if (entry) {
          entry.removed = true;
          forget(entry);
        }
        if (message.delivery && current?.mirror && current.submissionId === message.submissionId)
          mirror(message.delivery);
        return;
      }
      case "cleared": {
        epoch++;
        endAdmissions();
        deferred.clear();
        for (const entry of [...entries.values()]) {
          if (entry.owned) signOut(entry);
          else {
            entry.removed = true;
            forget(entry);
            show(viewOf(entry, { state: "signedOut", settledAt: now(), mirror: true }), false);
          }
        }
        ended = true;
        principal = claimed = null;
        return;
      }
    }
  }

  const unsubscribe = tabs?.subscribe(onTabMessage);

  /** Load what this device kept. Safe to call more than once. */
  function start(): Promise<void> {
    if (disposed || options.activePrincipal?.() === null) return Promise.resolve();
    started ??= (async () => {
      await restore();
      loaded = true;
    })();
    return started;
  }

  async function restore(): Promise<void> {
    const store = storage;
    if (!store) return;
    // A logout (here or in another tab) while this reads makes the snapshot
    // stale: what it holds was just cleared, and must not come back.
    const readIn = epoch;
    const login = admissionLogin;
    const stale = () =>
      disposed || epoch !== readIn || (!!options.deletions && login !== admissionLogin);
    let raws: unknown[];
    try {
      if (principal === null) {
        const storedPrincipal = await store.getPrincipalKey();
        if (stale()) return;
        // A hello may have established a newer principal while storage was
        // reading. Recheck after the await; its older snapshot cannot replace
        // that principal, including with an empty first-visit value.
        principal ??= storedPrincipal;
      }
      raws = await exclusive(() => loadHeld(store));
    } catch {
      // Unreadable for now. Nothing is restored, a Submit still tries the
      // store itself (and says Not saved if it fails), and the next
      // connection tries restoring again.
      if (!stale()) restoreFailed = true;
      return;
    }
    if (stale()) return;
    restoreFailed = false;
    const keys = new Set<string>();
    for (const raw of raws) {
      if (disposed) return;
      const item = parseQueuedAnswer(raw);
      if (!item) {
        options.onCorruptRecord?.();
        const id = (raw as { submissionId?: unknown } | null)?.submissionId;
        if (typeof id === "string") void storage.remove(id).catch(() => {});
        continue;
      }
      if (
        !admitted(item.principalKey) ||
        (options.deletions && item.principalKey !== principal) ||
        entries.has(item.submissionId)
      )
        continue;
      if (options.deletions && item.sessionId) {
        if (options.deletions.known(item.sessionId)) {
          void store.remove(item.submissionId).catch(() => {});
          continue;
        }
        defer(item);
        keys.add(item.sessionId);
      } else adopt(item);
    }
    if (!keys.size || !options.deletions) return;
    await options.deletions.validate(keys, "restore");
    if (stale()) return;
    // A legacy host may already be known when storage finishes loading.
    for (const key of keys) if (!blocked(key)) await resumeDeferred(key);
  }

  function adopt(item: QueuedAnswer) {
    if (entries.has(item.submissionId)) return;
    const entry = track(item, false);
    if (now() - item.submittedAt >= MAX_REPLAY_AGE_MS) {
      entry.owned = true;
      settle(entry, { state: "expired" });
      return;
    }
    applyToExchange(item);
    show(viewOf(entry), false);
    if (!tabs) {
      entry.owned = true;
      if (transport.ready()) replay(entry);
      return;
    }
    claim(entry);
  }

  async function resumeDeferred(key: string) {
    const store = storage;
    const pending = [...deferred].filter(([, item]) => item.sessionId === key);
    if (!store || !pending.length) return;
    const readIn = epoch;
    try {
      await exclusive(async () => {
        const rows = (await store.load()).map(parseQueuedAnswer);
        if (disposed || epoch !== readIn || blocked(key)) return;
        const login = options.deletions?.getState().principal ?? principal;
        for (const [id, expected] of pending) {
          if (deferred.get(id) !== expected) continue;
          deferred.delete(id);
          const item = rows.find((row) => row?.submissionId === id);
          if (
            item &&
            item.sessionId === key &&
            item.principalKey === expected.principalKey &&
            item.principalKey === login &&
            item.principalKey === principal
          )
            adopt(item);
        }
      });
    } catch {
      restoreFailed = true;
    }
  }

  return {
    start,
    submit,
    receipt,
    cancel,
    edit,
    retry,
    dismissed,
    logout,
    connected,
    disconnected,
    validated(key: string) {
      releaseAdmissions(key);
      void resumeDeferred(key);
      // Offline, this only redraws the card. replay() sends nothing then.
      for (const entry of entries.values()) if (entry.item.sessionId === key) replay(entry);
    },
    /** @internal Drop only answers and cancellations bound to this chat. */
    retire(sessionId: string) {
      releaseAdmissions(sessionId);
      for (const [id, item] of deferred)
        if (item.sessionId === sessionId) {
          deferred.delete(id);
          if (item.principalKey === principal) void storage?.remove(id).catch(() => {});
        }
      for (const entry of entries.values())
        if (entry.item.sessionId === sessionId) {
          entry.removed = true;
          forget(entry);
          void storage?.remove(entry.item.submissionId).catch(() => {});
        }
      for (const [id, item] of refused) if (item.sessionId === sessionId) refused.delete(id);
      for (const [id, item] of cancelled) if (item.sessionId === sessionId) cancelled.delete(id);
    },
    /** Submissions held on this device, for tests and measurement. */
    held: () => [...entries.values()].map((e) => ({ ...e.item, owned: e.owned })),
    dispose() {
      disposed = true;
      releaseAdmissions();
      epoch++;
      deferred.clear();
      saving.clear();
      principal = null;
      unsubscribe?.();
      for (const entry of [...entries.values()]) forget(entry);
      cancelled.clear();
      refused.clear();
    },
  };
}

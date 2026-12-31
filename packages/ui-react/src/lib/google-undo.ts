import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  GOOGLE_CALENDAR_APPROVAL_SCHEMA,
  GOOGLE_ERROR_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { BrainUiRoot } from "../root.js";
import { useBrainUiRoot } from "../root-context.js";
import { visibleTimeout } from "./visible-timeout.js";
import { ApiRequestError, requestJson } from "./api-client.js";

/*
 * A chat's recorded Google changes as this screen knows them (#4217, #5599):
 * one record per chat and root, shared by every turn journal of the chat and
 * by the chat's list of changes that may have happened, and kept while they
 * unmount and mount again. It holds the host's latest readable listing, each
 * inverse's last refusal on this screen, and the undos this screen has
 * running, so a journal opened while an undo's request is in flight shows it
 * running instead of offering it again. Every read takes the next revision,
 * and only the latest read's answer is applied.
 *
 * No request strands the record (#5599). A read is cancelled at its deadline
 * and counts as failed; one in flight when the last component showing the
 * chat's undo goes is abandoned, so the next one reads afresh. An undo whose
 * answer does not come in time may have run, and is never posted again from
 * here. An undo's hold (its running entry) is released only once a read
 * started after its answer came, or was given up on, has settled (as a
 * listing, or as the failed check that holds every Undo back), or by any
 * listing that shows it finished: a read a newer one overtook releases
 * nothing.
 *
 * The listing is read when a journal with Google rows or the chat's list
 * appears (joining a read already in flight), again whenever what a
 * component shows it for may have changed it (a Google write's result in the
 * chat), after every undo whatever it answered, just after the earliest
 * live inverse's `expiresAt`, and on a backoff while a result is pending,
 * the host holds an undo or a review back while Google is disconnected or
 * cannot be checked (#5974), or a listing read failed transiently. Nothing is read while nothing on screen shows the chat's undo.
 * A write's result never cuts a read in flight short or moves its deadline:
 * however many results come while it is in flight, one more read follows it
 * once it settles, so a listing settles while results keep coming (#5599).
 */

const ids = z.array(z.string());
/** One read request an undo answered (#5774), as the host names it: ids and host tokens only. */
const ANSWERED_READ = z.object({
  tool: z.enum(["get_message", "get_thread", "get_draft", "search_threads", "list_labels"]),
  target: z.string().nullable(),
  answer: z.enum(["allowed_once", "declined"]),
  reason: z.string().nullable(),
  withheld: z.literal(true).optional(),
});
type GoogleUndoReadView = z.infer<typeof ANSWERED_READ>;
/**
 * The reads an undo answered (#5774), each this screen can draw: one it cannot read (a tool a newer host added)
 * is left out, and the rest, the undo and the listing are still read. Absent when none is left.
 */
const ANSWERED_READS = z
  .array(z.unknown())
  .optional()
  .catch(undefined)
  .transform((reads) => {
    const readable = (reads ?? []).flatMap((read) => {
      const parsed = ANSWERED_READ.safeParse(read);
      return parsed.success ? [parsed.data] : [];
    });
    return readable.length ? readable : undefined;
  });
const UNKNOWN_CHANGE = z.object({
  // Keep the warning and any surviving call ID even if the inverse ID was damaged.
  inverseId: z.string().catch(""),
  operation: z.string().catch("unknown"),
  callId: z.string().optional().catch(undefined),
  cause: z.enum(["write", "undo"]),
  expired: z.boolean(),
  messageIds: ids,
  draftIds: ids,
  unnamedDraft: z.boolean(),
  /**
   * Why and when host start set the change aside (#5604). One this screen cannot read, a reason a newer host added
   * or a time no date can hold included, is left out: the change is still listed, and the listing still read.
   */
  setAside: z
    .object({
      reason: z.enum(["write_record_unreadable", "undo_record_unreadable"]),
      at: z.number().int().nonnegative().max(8_640_000_000_000_000),
    })
    .optional()
    .catch(undefined),
  /** The reads its undo answered (#5774). */
  reads: ANSWERED_READS,
});
const INVERSE = z
  .object({
    inverseId: z.string().min(1),
    callId: z.string().min(1),
    // Bad Calendar evidence withholds the review on this row alone.
    turnId: z.string().optional().catch(undefined),
    // An older host can omit the operation. A malformed one is not a legacy Gmail entry.
    operation: z.string().optional().catch("unknown"),
    // Null is unreadable: neither offered nor the host's word that the review is held back.
    compensation: z.boolean().nullable().optional().catch(null),
    expiresAt: z.number().optional(),
    undo: z.object({ available: z.boolean(), reason: z.string().nullable() }),
    reads: ANSWERED_READS,
  })
  .catch(({ input }) => {
    // One damaged row cannot disable the chat's other journal actions. Keep
    // either surviving ID so an ambiguous match still blocks a Calendar review.
    const row = input && typeof input === "object" ? input : {};
    return {
      inverseId: "inverseId" in row && typeof row.inverseId === "string" ? row.inverseId : "",
      callId: "callId" in row && typeof row.callId === "string" ? row.callId : "",
      operation: "unknown",
      undo: { available: false, reason: "record_unreadable" },
      reads: undefined,
    };
  });
/** What this screen takes from the host's listing; anything else in it is ignored. */
const LISTING = z.object({
  inverses: z.array(INVERSE),
  unknown: z.object({ changes: z.array(UNKNOWN_CHANGE) }),
  // Something is not offered only while Google is disconnected or cannot be checked (#5974).
  withheld: z.literal(true).optional().catch(undefined),
});
const RESULT = z.union([
  z.object({ ok: z.literal(true), reads: ANSWERED_READS }),
  z.object({
    ok: z.literal(false),
    error: z.object({ message: z.string().min(1) }),
    reads: ANSWERED_READS,
  }),
]);
type GoogleUndoListingView = z.infer<typeof LISTING>;

/** An answer that does not parse, or throws as it is read, is no answer (#5394). */
function parsed<T>(schema: z.ZodType<T>, answer: unknown): T | null {
  try {
    const result = schema.safeParse(answer);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Shown on the row when the undo's answer never arrived or could not be read: it may have run. */
const UNDO_ANSWER_LOST =
  "Brain lost this undo's answer, so it may have run. This row now shows where the host says it stands.";

/** The reasons of an inverse an undo used, or is using: its reads are the listing's alone (#5968). */
export const USED_UNDO: ReadonlySet<string | null> = new Set([
  "undo_running",
  "undone",
  "undone_partly",
  "undo_outcome_unknown",
]);

/** Not the Google owner, not this chat's, or a host without the routes: undo is not offered here. */
const NOT_OFFERED = new Set([401, 403, 404]);
/** How long after the earliest live inverse's `expiresAt` the listing is read again: the host's clock may run behind. */
const EXPIRY_GRACE_MS = 250;
/** Initial delay for checking a pending host result. Each further delay doubles up to the cap. */
const RUNNING_RECHECK_MS = 1_000;
const MAX_RUNNING_RECHECK_MS = 30_000;
/** The largest delay a timer takes. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * How long a listing read may take before it is cancelled and counts as
 * failed: a read of the host's own records, given the deadline of the
 * tracker's recovery read (`RECOVERY_READ_TIMEOUT_MS`,
 * `lib/tracker-client.ts`). A watchdog, not a timing the screen promises.
 */
const READ_DEADLINE_MS = 10_000;
/**
 * How long an undo's answer is waited for before it may have run: a request
 * the host answers by calling Gmail, given the deadline of a Gmail message's
 * detail request (`DETAIL_CALL_TIMEOUT_MS`, `lib/gmail-details.ts`). A
 * watchdog, not a timing the screen promises.
 */
const UNDO_DEADLINE_MS = 20_000;
// Allow for the account lock (30s), full event read (30s), change (60s)
// and connection setup. This bounds the UI wait, never the host's approval.
const CALENDAR_CONFIRM_DEADLINE_MS = 180_000;
/** What a request that outlived its deadline answers: nothing waits for it any more. */
const LATE = Symbol("late");

/** The request `start` makes, or `LATE` once `ms` have passed; `onLate` runs first. A throw is its rejection. */
function within<T>(
  start: () => Promise<T>,
  ms: number,
  onLate: () => void = () => {},
): { answer: Promise<T | typeof LATE>; stop: () => void } {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    deadline = setTimeout(() => {
      onLate();
      resolve(LATE);
    }, ms);
  });
  const answer = Promise.race([new Promise<T>((resolve) => resolve(start())), late]);
  return { answer, stop: () => clearTimeout(deadline) };
}

interface CalendarSubmission {
  callId: string;
  turnId: string;
  operation: string;
  inverseId: string;
}
type CalendarAnswer = CalendarSubmission & {
  status: "pending" | "confirmed" | "uncertain";
  checkUntil?: number;
};

/**
 * One Undo pressed on this screen, kept so its answer still has a row when the listing leaves the change out (#5974):
 * its ids and how the listing last named it, nothing else. `pressed`: no listing has settled it yet. `used`: an undo
 * used the change since, or is using it, so a refusal that said it did not run no longer describes it. `unlisted`: left
 * out of a listing that holds something back, which does not say what, so whether its record survives is unknown.
 * `gone`: left out of a listing that holds nothing back, so its record is deleted.
 */
interface PressedUndo {
  inverseId: string;
  /** The sign-in it was pressed under: it is drawn under no other. */
  signIn: number;
  row: "pressed" | "listed" | "used" | "unlisted" | "gone";
}

export interface GoogleUndoView {
  /** The host's latest readable listing, kept when a later read fails; null until one is read. */
  listing: GoogleUndoListingView | null;
  /**
   * Whether the host offers undo here: false while the latest read, before
   * any listing, was turned away as not this owner's, not this chat's, or not
   * a route it has (401, 403, 404); null until a read says, and again once a
   * later read before any listing fails for another reason.
   */
  offered: boolean | null;
  /** The latest read failed for any other reason: the last word is in doubt, and nothing offers Undo. */
  unverified: boolean;
  /** A disconnect can purge the inverse before the post-submit read. Keep
   * the original identifiers and result, never the ticket or event details. */
  calendarAnswers: ReadonlyMap<string, CalendarAnswer>;
  /** Each inverse's last refusal on this screen, by inverse id. */
  refusals: Readonly<Record<string, string>>;
  /**
   * The reads each inverse's last undo on this screen answered, as its answer named them (#5774), by inverse id:
   * the listing names them only for a used inverse, and an undo refused before it ran gives its inverse back. Never
   * drawn for a used one (#5968): another screen's attempt may have used it since. A new undo of it drops them.
   */
  reads: Readonly<Record<string, readonly GoogleUndoReadView[]>>;
  /**
   * The inverses whose undo this screen has running: its request is in
   * flight, or no listing read since its answer has settled yet.
   */
  running: readonly string[];
  /** The undos pressed on this screen, by the call each reverses; read through `unlistedUndo`. */
  pressed: ReadonlyMap<string, PressedUndo>;
}

const EMPTY: GoogleUndoView = Object.freeze({
  listing: null,
  offered: null,
  unverified: false,
  calendarAnswers: new Map(),
  refusals: Object.freeze({}),
  reads: Object.freeze({}),
  running: Object.freeze([]) as readonly string[],
  pressed: new Map(),
});

/** One listing read in flight. */
interface Read {
  revision: number;
  /** Cancels its request: overtaken, abandoned, or past its deadline. */
  controller: AbortController;
  stop: () => void;
}

/** One undo this screen has running, held until a listing says where it stands. */
interface Hold {
  /** Settles every press of it once the hold is released. */
  done: Promise<void>;
  release: () => void;
  /** The revision of the read started once its answer came or was given up on; null until then. */
  after: number | null;
  /** What its answer said, drawn on its row once the hold is released: null once it ran. */
  refusal: string | null;
  /** The reads its answer named (#5774), drawn under its row once the hold is released. */
  reads: readonly GoogleUndoReadView[];
}

interface ChatUndo {
  root: BrainUiRoot;
  sessionId: string;
  view: GoogleUndoView;
  listeners: Set<() => void>;
  revision: number;
  reading: Read | null;
  /** A Gmail write's result came after the read in flight left: one more read follows it once it settles. */
  trailing: boolean;
  undos: Map<string, Hold>;
  /** Each inverse's newest undo on this screen, its hold released or not: only its answer's reads are kept (#5968). */
  latest: Map<string, Hold>;
  timer: (() => void) | null;
  /** Consecutive checks for a pending host result. */
  runningChecks: number;
  /** A failed listing may recover. Do not retry a refusal of access. */
  retryListing: boolean;
  /** Expiries already past when read again: each is read again once, whatever the host's clock says. */
  expiriesChecked: Set<number>;
}

const chats = new WeakMap<BrainUiRoot, Map<string, ChatUndo>>();

function chatUndo(root: BrainUiRoot, sessionId: string): ChatUndo {
  let byChat = chats.get(root);
  if (!byChat) chats.set(root, (byChat = new Map()));
  let chat = byChat.get(sessionId);
  if (!chat) {
    chat = {
      root,
      sessionId,
      view: EMPTY,
      listeners: new Set(),
      revision: 0,
      reading: null,
      trailing: false,
      undos: new Map(),
      latest: new Map(),
      timer: null,
      runningChecks: 0,
      retryListing: false,
      expiriesChecked: new Set(),
    };
    byChat.set(sessionId, chat);
  }
  return chat;
}

function update(chat: ChatUndo, patch: Partial<GoogleUndoView>) {
  chat.view = { ...chat.view, ...patch };
  schedule(chat);
  for (const listener of [...chat.listeners]) listener();
}

/** While the listing is visible, refresh at expiry or while the host still has a pending result. */
function schedule(chat: ChatUndo) {
  chat.timer?.();
  chat.timer = null;
  const inverses = chat.view.listing?.inverses ?? [];
  if (chat.listeners.size === 0 || (chat.view.unverified && !chat.retryListing)) return;
  const now = Date.now();
  const expiries = inverses
    .filter(
      (entry) =>
        (entry.undo.available || entry.compensation) && typeof entry.expiresAt === "number",
    )
    .map((entry) => entry.expiresAt!)
    .filter((at) => at > now || !chat.expiriesChecked.has(at));
  // A Calendar tool can return before the host has saved its final outcome.
  // Refresh only the listing, never the change itself.
  const pending =
    chat.retryListing ||
    // The host offers it again once Google can be checked, and nothing else on this screen would say so (#5974).
    chat.view.listing?.withheld === true ||
    inverses.some((entry) => {
      if (entry.undo.reason === "undo_running") return !chat.undos.has(entry.inverseId);
      if (entry.undo.reason === "write_in_progress")
        return entry.operation?.startsWith("calendar.");
      // A reply lost before the host claims the change can leave its original
      // proposal visible. Watch for settlement while the ticket could be used.
      const answer = chat.view.calendarAnswers.get(entry.callId);
      return (
        entry.undo.reason === "separate_approval" &&
        answer?.status === "uncertain" &&
        entry.inverseId === answer.inverseId &&
        (answer.checkUntil ?? 0) > now
      );
    });
  if (!pending) chat.runningChecks = 0;
  let wait = expiries.length ? Math.max(0, Math.min(...expiries) - now) + EXPIRY_GRACE_MS : null;
  if (pending) {
    const recheck = Math.min(RUNNING_RECHECK_MS * 2 ** chat.runningChecks, MAX_RUNNING_RECHECK_MS);
    wait = wait === null ? recheck : Math.min(wait, recheck);
  }
  if (wait === null) return;
  chat.timer = visibleTimeout(
    () => {
      chat.timer = null;
      const at = Date.now();
      for (const expiry of expiries) if (expiry <= at) chat.expiriesChecked.add(expiry);
      if (pending) chat.runningChecks++;
      readAfterResult(chat.root, chat.sessionId);
    },
    Math.min(wait, MAX_TIMER_MS),
  );
}

/**
 * Cancels the read in flight, if any. Its answer is never applied: a read
 * that overtakes it takes the next revision, and one that abandons it moves
 * the revision on.
 */
function endRead(chat: ChatUndo) {
  const read = chat.reading;
  if (!read) return;
  chat.reading = null;
  read.stop();
  read.controller.abort();
}

/** Whether the listing shows the inverse's undo over: it lists it, offers no Undo, and is not running it. */
function finished(listing: GoogleUndoListingView, inverseId: string): boolean {
  const entry = listing.inverses.find((candidate) => candidate.inverseId === inverseId);
  return (
    entry !== undefined &&
    entry.undo.reason !== "record_unreadable" &&
    !entry.undo.available &&
    entry.undo.reason !== "undo_running" &&
    entry.undo.reason !== "separate_approval"
  );
}

/** A listing may settle a submission before its HTTP answer, or after a
 * lost reply. Only the exact, unambiguous original row can confirm it. */
function reconcileCalendarAnswers(
  answers: GoogleUndoView["calendarAnswers"],
  listing: GoogleUndoListingView,
) {
  let changed: Map<string, CalendarAnswer> | undefined;
  for (const [callId, answer] of answers) {
    if (answer.status === "confirmed") continue;
    const matches = (entry: { callId?: string; inverseId: string }) =>
      entry.callId === callId || entry.inverseId === answer.inverseId;
    const rows = listing.inverses.filter(matches);
    const row = rows[0];
    if (
      rows.length === 1 &&
      row &&
      row.callId === callId &&
      row.inverseId === answer.inverseId &&
      row.turnId === answer.turnId &&
      row.operation === answer.operation &&
      !row.undo.available &&
      row.undo.reason === "undone" &&
      !listing.unknown.changes.some(matches)
    ) {
      changed ??= new Map(answers);
      changed.set(callId, { ...answer, status: "confirmed" });
    }
  }
  return changed ?? answers;
}

/**
 * What a listing says of each undo pressed on this screen (#5974). One it leaves out keeps only its refusal: the reads
 * its answer named go at once, since its record may be deleted. `withheld` is the whole listing's word, and a purge of
 * one account keeps another's changes, so it never says that this one survives. The refusal, the host's own words for
 * the press, stays while the listing cannot tell, and ends at the next listing once the record is known to be deleted.
 * One still running waits for its answer.
 *
 * A listing that shows the change undone ends its refusal for good (#6840): an undo ran, whoever pressed it. One that
 * shows it partly undone, uncertain or running keeps the refusal while it is listed, and no longer: the host never holds
 * a used change back, so left out it is deleted, and an earlier "Nothing was changed." alone would be false. Only a lost
 * answer outlives a running undo, which may be the one that lost it.
 */
function reconcilePressed(
  chat: ChatUndo,
  listing: GoogleUndoListingView,
  refusals: Record<string, string>,
  reads: Record<string, readonly GoogleUndoReadView[]>,
) {
  const pressed = new Map(chat.view.pressed);
  for (const [callId, undo] of pressed) {
    const { inverseId, row } = undo;
    if (chat.undos.has(inverseId)) continue;
    const entry = listing.inverses.find((candidate) => candidate.inverseId === inverseId);
    const undone = entry?.undo.reason === "undone";
    if (entry && !undone) {
      const { available, reason } = entry.undo;
      const used =
        reason === "undo_running"
          ? refusals[inverseId] !== UNDO_ANSWER_LOST
          : USED_UNDO.has(reason) || (row === "used" && !available);
      pressed.set(callId, { ...undo, row: used ? "used" : "listed" });
      continue;
    }
    delete reads[inverseId];
    const over = undone || row === "used";
    if (!over && listing.withheld) pressed.set(callId, { ...undo, row: "unlisted" });
    else if (!over && inverseId in refusals && (row === "pressed" || row === "unlisted"))
      pressed.set(callId, { ...undo, row: "gone" });
    else {
      delete refusals[inverseId];
      pressed.delete(callId);
    }
  }
  return pressed;
}

/**
 * The undo pressed on this screen for a call the listing leaves out (#5974), or null: running, or refused. It does not
 * say whether the change's record survives. A change nobody pressed Undo for here stays left out.
 */
export function unlistedUndo(
  root: BrainUiRoot,
  view: GoogleUndoView,
  callId: string,
): { inverseId: string; running: boolean } | null {
  const undo = view.pressed.get(callId);
  if (!undo || undo.signIn !== root.authLock.epoch()) return null;
  const { inverseId } = undo;
  const running = view.running.includes(inverseId);
  return running || inverseId in view.refusals ? { inverseId, running } : null;
}

/**
 * Applies the latest read's outcome. A listing replaces the last; a read
 * turned away before any listing says undo is not offered here; any other
 * failure keeps the last listing and marks it unverified, and replaces an
 * earlier "not offered" with the failed check. Each undo's hold is released
 * once a read started after its answer has settled, or when the listing shows
 * it finished, which wins over a request still in flight.
 */
function applyRead(
  chat: ChatUndo,
  revision: number,
  listing: GoogleUndoListingView | null,
  error: unknown,
) {
  chat.retryListing =
    !listing && !(error instanceof ApiRequestError && NOT_OFFERED.has(error.status));
  const patch: Partial<GoogleUndoView> = listing
    ? { listing, offered: true, unverified: false }
    : chat.view.listing === null &&
        error instanceof ApiRequestError &&
        NOT_OFFERED.has(error.status)
      ? { offered: false, unverified: false }
      : { offered: chat.view.listing === null ? null : true, unverified: true };
  if (listing && chat.view.calendarAnswers.size)
    patch.calendarAnswers = reconcileCalendarAnswers(chat.view.calendarAnswers, listing);
  const refusals = { ...chat.view.refusals };
  const reads = { ...chat.view.reads };
  const released: Hold[] = [];
  for (const [inverseId, hold] of chat.undos) {
    const fresh = hold.after !== null && hold.after <= revision;
    if (!fresh && !(listing && finished(listing, inverseId))) continue;
    if (fresh && hold.refusal !== null) refusals[inverseId] = hold.refusal;
    else delete refusals[inverseId];
    if (fresh && hold.reads.length) reads[inverseId] = hold.reads;
    else delete reads[inverseId];
    chat.undos.delete(inverseId);
    released.push(hold);
  }
  if (listing) patch.pressed = reconcilePressed(chat, listing, refusals, reads);
  update(chat, { ...patch, refusals, reads, running: [...chat.undos.keys()] });
  for (const hold of released) hold.release();
}

/**
 * Reads the chat's listing and returns the read's revision. A read already
 * in flight answers for this one unless `fresh`, which an undo asks for
 * after its answer. The listing may have changed, so the read
 * in flight is cancelled. A read past its deadline is cancelled and counts as
 * failed. It never throws.
 */
function readGoogleUndo(
  root: BrainUiRoot,
  sessionId: string,
  { fresh = false }: { fresh?: boolean } = {},
): number {
  const chat = chatUndo(root, sessionId);
  if (!fresh && chat.reading) return chat.reading.revision;
  endRead(chat);
  // It leaves after every result so far.
  chat.trailing = false;
  const revision = ++chat.revision;
  const controller = new AbortController();
  const { answer, stop } = within(
    () => root.api.listGoogleInverses(sessionId, controller.signal),
    READ_DEADLINE_MS,
    () => controller.abort(),
  );
  const read: Read = { revision, controller, stop };
  chat.reading = read;
  void answer
    .then(
      (value) =>
        value === LATE
          ? { listing: null, error: LATE }
          : { listing: parsed(LISTING, value), error: null as unknown },
      (error: unknown) => ({ listing: null, error }),
    )
    .then(({ listing, error }) => {
      stop();
      if (chat.reading === read) chat.reading = null;
      // Overtaken by a newer read, or abandoned: no answer, and it releases no hold.
      if (chat.revision !== revision) return;
      applyRead(chat, revision, listing, error);
      // Results came while it was in flight: one read follows, after the latest of them.
      if (chat.trailing) void readGoogleUndo(root, sessionId);
    });
  return revision;
}

/**
 * Reads the chat's listing after a Google write's result (#5599): at once when
 * no read is in flight, or else once the read in flight has settled, which
 * keeps its deadline. However many results come while one is in flight, one
 * read follows it, and it leaves after the latest of them.
 */
function readAfterResult(root: BrainUiRoot, sessionId: string) {
  const chat = chatUndo(root, sessionId);
  if (chat.reading) chat.trailing = true;
  else void readGoogleUndo(root, sessionId);
}

/** What one undo's answer gives its row: its refusal, and the reads it answered (#5774). */
interface UndoAnswer {
  refusal: string | null;
  reads: readonly GoogleUndoReadView[];
}
const lostAnswer = (refusal: string): UndoAnswer => ({ refusal, reads: [] });

/**
 * The undo's refusal for its row, or null once it ran: the host's words for
 * `ok: false`, a 4xx's message (it ran nothing), and for an answer lost,
 * unreadable or not in by its deadline, that it may have run. With it, the
 * reads the answer named (#5774); an answer not read names none. A request
 * past its deadline is cancelled, so it does not stay open (#5599). Never rejects.
 */
async function undoAnswer(
  root: BrainUiRoot,
  sessionId: string,
  inverseId: string,
): Promise<UndoAnswer> {
  const controller = new AbortController();
  const { answer, stop } = within(
    () => root.api.undoGoogleInverse(sessionId, inverseId, controller.signal),
    UNDO_DEADLINE_MS,
    () => controller.abort(),
  );
  try {
    const result = await answer;
    // No answer in time: it may have run, and it is never posted again from here.
    if (result === LATE) return lostAnswer(UNDO_ANSWER_LOST);
    const read = parsed(RESULT, result);
    if (read === null) return lostAnswer(UNDO_ANSWER_LOST);
    return { refusal: read.ok ? null : read.error.message, reads: read.reads ?? [] };
  } catch (reason) {
    return lostAnswer(
      reason instanceof ApiRequestError && reason.status >= 400 && reason.status < 500
        ? reason.message
        : UNDO_ANSWER_LOST,
    );
  } finally {
    stop();
  }
}

/**
 * Posts one undo and settles once its hold is released: once a listing read
 * after its answer came (or was given up on) has settled, its refusal then
 * kept for its row, or once any listing shows it finished, the listing's word
 * then standing for it and a later answer giving only the reads it named (#5968). While it runs, every
 * journal of the chat shows the inverse running; a second press anywhere joins
 * it rather than posting again. Its call is remembered, so a listing that then
 * leaves the change out does not take its answer away (#5974).
 */
export function undoGoogleInverse(
  root: BrainUiRoot,
  sessionId: string,
  inverseId: string,
): Promise<void> {
  const chat = chatUndo(root, sessionId);
  const entry = chat.view.listing?.inverses.find((candidate) => candidate.inverseId === inverseId);
  if (entry && !chat.undos.has(inverseId)) {
    const signIn = root.authLock.epoch();
    const pressed = new Map(chat.view.pressed);
    pressed.set(entry.callId, { inverseId, signIn, row: "pressed" });
    update(chat, { pressed });
  }
  return holdChange(root, sessionId, inverseId, () => undoAnswer(root, sessionId, inverseId));
}

/** A Calendar approval and a Gmail undo use different endpoints but share
 * the same hold across journal remounts until the listing reconciles. */
function holdChange(
  root: BrainUiRoot,
  sessionId: string,
  inverseId: string,
  run: () => Promise<UndoAnswer>,
) {
  const chat = chatUndo(root, sessionId);
  const running = chat.undos.get(inverseId);
  if (running) return running.done;
  let release!: () => void;
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold: Hold = { done, release, after: null, refusal: null, reads: [] };
  chat.undos.set(inverseId, hold);
  chat.latest.set(inverseId, hold);
  // An earlier attempt's reads never show under this one (#5968).
  const { [inverseId]: _earlier, ...kept } = chat.view.reads;
  update(chat, { reads: kept, running: [...chat.undos.keys()] });
  void run().then(({ refusal, reads }) => {
    if (chat.undos.get(inverseId) !== hold) {
      // A listing already showed it finished: that word stands. It names no reads for an inverse a refused undo gave
      // back, so this answer's are kept (#5968), unless a newer undo of it started here, an undo used it, or the
      // listing leaves it out, when its record may be deleted (#5974).
      const entry = chat.view.listing?.inverses.find((item) => item.inverseId === inverseId);
      if (
        reads.length &&
        chat.latest.get(inverseId) === hold &&
        entry &&
        !USED_UNDO.has(entry.undo.reason)
      )
        update(chat, { reads: { ...chat.view.reads, [inverseId]: reads } });
      return;
    }
    hold.refusal = refusal;
    hold.reads = reads;
    hold.after = readGoogleUndo(root, sessionId, { fresh: true });
  });
  return done;
}

/**
 * The chat's undo as this screen knows it, read when `wanted` first holds for
 * this component (joining a read already in flight) and again whenever
 * `trigger` changes while it does: a read that left before the change may not
 * show it, so one leaves after it, once any read in flight has settled
 * (#5599). Subscribing keeps its timers running; the last component to
 * unsubscribe stops them.
 */
export function useGoogleUndo(
  sessionId: string | null,
  wanted: boolean,
  trigger?: unknown,
): GoogleUndoView {
  const root = useBrainUiRoot();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!sessionId || !wanted) return () => {};
      const chat = chatUndo(root, sessionId);
      chat.listeners.add(listener);
      if (chat.listeners.size === 1) schedule(chat);
      return () => {
        chat.listeners.delete(listener);
        if (chat.listeners.size > 0) return;
        chat.timer?.();
        chat.timer = null;
        // Nothing shows the chat's undo now: a read in flight is abandoned, so
        // whatever shows it next reads afresh instead of joining it.
        if (chat.reading) {
          endRead(chat);
          chat.revision++;
        }
      };
    },
    [root, sessionId, wanted],
  );
  const view = useSyncExternalStore(subscribe, () =>
    sessionId && wanted ? chatUndo(root, sessionId).view : EMPTY,
  );
  // The chat and trigger this component last read for: a changed trigger in the same chat reads again.
  const read = useRef<{ root: BrainUiRoot; sessionId: string; trigger: unknown } | null>(null);
  useEffect(() => {
    if (!sessionId || !wanted) {
      read.current = null;
      return;
    }
    const last = read.current;
    const changed =
      last !== null &&
      last.root === root &&
      last.sessionId === sessionId &&
      !Object.is(last.trigger, trigger);
    read.current = { root, sessionId, trigger };
    if (changed) readAfterResult(root, sessionId);
    else void readGoogleUndo(root, sessionId);
  }, [root, sessionId, wanted, trigger]);
  return view;
}

const PREVIEW = z.strictObject({
  ok: z.literal(true),
  approvalId: z.uuid(),
  card: GOOGLE_CALENDAR_APPROVAL_SCHEMA,
});
export type CalendarPreview = z.infer<typeof PREVIEW> & { validUntil: number };
const CONFIRMED = z.strictObject({ ok: z.literal(true), operation: z.string() });

const REFUSED = z.strictObject({
  ok: z.literal(false),
  error: GOOGLE_ERROR_SCHEMA,
});

// The route returns a 4xx before dispatch. A lost answer or a server
// error may follow a write and must keep the outcome uncertain.
const HTTP_REFUSED = Symbol("refused");

async function compensationRequest(root: BrainUiRoot, sessionId: string, body: object) {
  const controller = new AbortController();
  const { answer, stop } = within(
    () =>
      requestJson<unknown>(
        root.request,
        root.apiBase() +
          "/sessions/" +
          encodeURIComponent(sessionId) +
          "/google/inverses/compensation",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          cache: "no-store",
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      ),
    "approvalId" in body ? CALENDAR_CONFIRM_DEADLINE_MS : UNDO_DEADLINE_MS,
    () => controller.abort(),
  );
  try {
    return await answer;
  } catch (reason) {
    return reason instanceof ApiRequestError && reason.status >= 400 && reason.status < 500
      ? HTTP_REFUSED
      : null;
  } finally {
    stop();
  }
}

/** Measure the five minutes from before the request. The host enforces the
 * actual ticket lifetime and consumes it on the first answer. */
export async function previewCalendarChange(
  root: BrainUiRoot,
  sessionId: string,
  inverseId: string,
  operation: string,
) {
  const validUntil = Date.now() + 300_000;
  const result = parsed(PREVIEW, await compensationRequest(root, sessionId, { inverseId }));
  if (
    !result?.card.payload.compensation ||
    result.card.operation !==
      (operation === "calendar.event.create" ? "calendar.event.delete" : "calendar.event.update")
  )
    return null;
  return { ...result, validUntil };
}

export function confirmCalendarChange(
  root: BrainUiRoot,
  sessionId: string,
  submission: CalendarSubmission,
  preview: CalendarPreview,
) {
  const { inverseId, callId } = submission;
  return holdChange(root, sessionId, inverseId, async () => {
    const chat = chatUndo(root, sessionId);
    const pending: CalendarAnswer = { ...submission, status: "pending" };
    update(chat, { calendarAnswers: new Map(chat.view.calendarAnswers).set(callId, pending) });
    const { approvalId, card } = preview;
    const response = await compensationRequest(root, sessionId, {
      inverseId,
      approvalId,
      channel: "card",
      card,
    });
    // A matching listing can already have confirmed this change. A late
    // answer must not replace that evidence or a newer submission.
    if (chat.view.calendarAnswers.get(callId) !== pending) return { refusal: null, reads: [] };
    const calendarAnswers = new Map(chat.view.calendarAnswers);
    const refused = parsed(REFUSED, response);
    if (response === HTTP_REFUSED || (refused && refused.error.code !== "outcome_unknown")) {
      calendarAnswers.delete(callId);
      update(chat, { calendarAnswers });
      return lostAnswer("Separate change refused. Request a fresh review.");
    }
    const confirmed = parsed(CONFIRMED, response)?.operation === card.operation;
    calendarAnswers.set(
      callId,
      confirmed
        ? { ...submission, status: "confirmed" }
        : { ...submission, status: "uncertain", checkUntil: preview.validUntil },
    );
    update(chat, { calendarAnswers });
    return { refusal: null, reads: [] };
  });
}

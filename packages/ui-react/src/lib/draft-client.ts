import { visibleTimeout } from "./visible-timeout.js";
import {
  COMPOSER_FILES_CAPABILITY,
  type AttachmentFile,
  type ChatImageAttachment,
  type ClientMessage,
  type Draft,
  type DraftRef,
  type DraftSaveResponse,
  type ServerMessage,
  type SessionDraftLimits,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { createDraftApi, type DraftApi, type DraftCallResult } from "./draft-api.js";
import {
  bindableFiles,
  draftSessionIds,
  spokenChats,
  draftSnapshots,
  savedSnapshots,
  hasContent,
  holdsSnapshots,
  snapshotSaveList,
  type ComposerDraft,
  type ComposerSnapshot,
  type DraftFile,
  type DraftSend,
  type DraftStoreState,
} from "../stores/draft-state.js";
import { followSends, sentBelow } from "./send-order.js";
import { detectClientEnvironment } from "./client-environment.js";
import { restorationOf, type MessageAttachment, type MessageClaim } from "../stores/chat-state.js";
import type { PendingAttachment } from "./image-attachments.js";
import { moveTracks, parkTracks, removeTracks, trackKey, unparkTracks } from "./draft-tracks.js";
import { parkFiles, unparkFiles } from "./draft-files.js";
import { parkPhotos, unparkPhotos } from "./draft-photos.js";
import { parkDictation } from "../voice/dictation-capture.js";
import { readVpnCheck, validAccountKey } from "./vpn-check.js";
import { ensureFrame, frameOf, framesFor, subscribeFrames } from "./image-frames.js";

/** How long a Check again may wait for the host before it counts as unreachable. */
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Keeps one root's drafts (D52 §5, #951) in step with the host and with the
 * messages sent from them.
 *
 * - **Saving.** Only a host that advertises `capabilities.sessionDrafts`
 *   is asked. A changed draft is saved after a pause, images uploaded first,
 *   under If-Match of the revision it last acknowledged; a draft emptied by
 *   the reader is deleted at that revision. A refusal is never reported as
 *   a save, and nothing local is dropped because of one.
 * - **Restoring.** Every hello, and every return to the page, lists the
 *   host's drafts: a newer version replaces a clean draft and is a conflict
 *   on a dirty one, and a draft another device deleted goes only if nothing
 *   here is newer.
 * - **Sends.** The host's acceptance, refusal or silence settles exactly
 *   the request it names. Nothing is sent again without the reader's
 *   Send again.
 *
 * Every call is an authenticated data operation: none sends a message,
 * starts a turn, answers a question or grants anything.
 */

/** A pause in typing before a change is saved. */
const SAVE_DELAY_MS = 800;
/**
 * While a chat is full of outgoing snapshots, how often a visible tab asks the
 * host whether another tab or device freed a slot (#3155, maintainer ruling A
 * of 2026-11-08: a bounded re-read; there is no draft change frame).
 */
const FULL_RECHECK_MS = 15_000;
/** Backoff for a save that got no answer or a transient refusal. */
const RETRY_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000];
/** How often a due message's preview is read again before the message returns unsent (#3987). */
const FRAME_TRIES = 3;
/** Beside a restored message whose Send, or Send again, could not read its files. */
const FILES_NOT_READ = "Its files couldn't be read, so it wasn't sent. Try again.";
/**
 * Reads a refresh keeps out at once (#5264): a reconnect that finds many
 * drafts changed elsewhere neither waits on one read at a time nor asks for
 * all of them together.
 */
const REFRESH_READS = 4;
/**
 * At most this many calls for one edit of a draft end in a 400 (#4566). A
 * 400 is the host's answer to the body, and it gives the same answer to
 * the same body: one recovery (a re-upload, a re-read list, gone files
 * dropped) is tried, and then the client stops until the content changes.
 */
const MAX_REFUSED_CALLS = 2;
/**
 * No answer that says what the host did with a call. A proxy that gave up
 * (502, 504) says nothing about the host; 503 and 507 are refusals.
 */
const noVerdict = (result: DraftCallResult<unknown>) =>
  !result.ok &&
  (result.status === 0 || (result.status >= 500 && result.status !== 503 && result.status !== 507));

/** What a 400 was recovered as: each kind of recovery is tried once per edit. */
type RefusalKind = "image" | "file" | "list" | "other";

/** Errors the host sends for a frame it could not tie to a request, when they name none. */
const UNCORRELATED = ["RATE_LIMITED", "PARSE_ERROR", "INTERNAL_ERROR"];

/**
 * A send's frames as its transcript row draws them. The pictures a photo set
 * is shown to the model as name the set (`ChatImageAttachment.fileId`) and
 * are left out: the set has its own row (#6586).
 */
function framePreviews(
  frames: readonly ChatImageAttachment[],
  files: readonly DraftFile[] = [],
): MessageAttachment[] {
  const sets = files.filter((f) => f.file.kind === "photo-set").map((f) => f.file.fileId);
  return frames
    .filter((frame) => !frame.fileId || !sets.includes(frame.fileId))
    .map((frame) => ({
      previewUrl: `data:${frame.mediaType};base64,${frame.data}`,
      mediaType: frame.mediaType,
      ...(frame.fileId ? { fileId: frame.fileId } : {}),
    }));
}

type Frames = NonNullable<ReturnType<typeof framesFor>>;

/** A draft save as this tab sent it. */
interface Save {
  ifMatch: number;
  idempotencyKey: string;
  edit: number;
  /** False for the first of a Send again swap's two saves. */
  complete: boolean;
  body: {
    sessionId: string | null;
    text: string;
    attachmentIds: string[];
    fileIds?: string[];
    snapshots?: ReturnType<typeof snapshotSaveList>["writes"];
  };
  uploads: Map<PendingAttachment, string>;
}

interface DraftClientOptions {
  send: (msg: ClientMessage) => boolean;
  noteTurnSend?: (requestId: string) => void;
  api?: DraftApi;
}

/**
 * Runs calls that move a draft's revision outside its saves (a photo set's
 * first photo, or reopening one, #6585) while no save of the draft is out and
 * no message is being sent from it, and lets none start until `run` is done.
 * Otherwise a save would name a revision the host has just left, and that
 * reads as another device's change.
 */
type DraftGate = (
  draftId: string,
  sessionId: string | null,
  run: (target: { draftId: string; sessionId: string | null }) => Promise<void>,
) => Promise<void>;
const gates = new WeakMap<object, DraftGate>();
/** @internal One root's gate, for the photo sets of its drafts. */
export const draftGate = (root: BrainUiServices): DraftGate => gates.get(root.stores)!;

/** What a receipt says of the turn it is for. */
type ReceiptTurn = Pick<MessageClaim, "turnId" | "failed" | "below">;

const missed = new WeakMap<object, (draftId: string, sessionId: string | null) => Promise<void>>();
/** @internal The host has no such draft. Its chat may have been deleted: that is asked before the draft moves on. */
export const draftMissing = (root: BrainUiServices, draftId: string, sessionId: string | null) =>
  missed.get(root.stores)!(draftId, sessionId);

export function createDraftClient(root: BrainUiServices, options: DraftClientOptions) {
  const drafts = root.stores.drafts;
  const chat = root.stores.chat;
  const calls = options.api ?? createDraftApi(root.apiBase, root.request);
  let disposed = false;
  /** Drafts with a call in flight: one at a time per draft. */
  const busy = new Set<string>();
  /** The ones a gate call has: they outlast a login change, as the call may still have to be asked about. */
  const gateRuns = new Set<string>();
  /** Gate calls that wait for a draft to be free. */
  const gateWaits = new Set<() => void>();
  const freed = () => {
    const all = [...gateWaits];
    gateWaits.clear();
    for (const again of all) again();
  };
  /**
   * Drafts with a save, bind or delete that got no answer saying what the host
   * did with it, and none carried out since: the revision may have moved
   * already. Each is retried.
   */
  const unproven = new Set<string>();
  /** Notes whether the revision is known after a call that moves it. */
  async function settles<T>(draftId: string, call: Promise<DraftCallResult<T>>) {
    const result = await call;
    if (noVerdict(result)) unproven.add(draftId);
    // A refusal says nothing about an earlier call that got no answer.
    else if (result.ok) unproven.delete(draftId);
    return result;
  }
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const failures = new Map<string, number>();
  /** 400s for one edit of a draft (#4566): a refused edit is not sent again. */
  const refusals = new Map<
    string,
    { edit: number; counts: Partial<Record<RefusalKind, number>> }
  >();
  /**
   * A refused save whose missing originals are still to be found (#4566):
   * its read got no answer. The read is tried again, never the refused body.
   */
  const recoveries = new Map<
    string,
    { edit: number; fileIds: string[]; body: { message?: string } }
  >();
  /** Drafts whose refused snapshot list is being read again: no save goes out meanwhile. */
  /** The edit each re-read belongs to: a newer edit is saved as itself, and ends the re-read. */
  const reconciling = new Map<string, number>();
  const reconcileTimers = new Map<string, () => void>();
  /** Idempotency keys per draft for the save in flight: a retry of the same body reuses it. */
  const saveKeys = new Map<string, { body: string; key: string }>();
  /**
   * The save this tab last sent per draft and got no answer for (#3155):
   * what Check again compares the host's draft with. The host may have stored
   * it, so nothing else is saved or sent from the draft first: it is asked for
   * again as it was, over HTTP, which stores or confirms it and sends no
   * message (#6281). Cleared by an answer about that save.
   */
  const unanswered = new Map<string, Save>();
  /**
   * The combined sends on their way (#6281), by request: `answer` takes what
   * the host said of the save, or status 0 for nothing. Applied before the
   * next frame is read, since that may be the message's acceptance.
   */
  const commands = new Map<
    string,
    { revision: number; answer: (result: DraftCallResult<DraftSaveResponse>) => void }
  >();
  const uploadKeys = new WeakMap<PendingAttachment, Map<string, string>>();
  /** Bumped whenever a draft's host copy changes, so a list read before it cannot judge it. */
  const hostSeq = new Map<string, number>();
  /** A device fork replaces an entry with another writer's retained version. */
  const deviceSeq = new Map<string, number>();
  let listing = false;
  let refreshAgain = false;
  const deferredReads = new Map<string, string>();
  let principal: string | null = null;
  /** A host has named a login on this page: the next change is another sign-in. */
  let named = false;
  /**
   * The account of that login. The connection store's key follows the cookie,
   * which another tab can replace while this page's socket is down.
   */
  let account: string | null = null;
  let verifyTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  // HTTP and the socket can outlive each other. Compare the generation,
  // including when the login changes twice before an earlier call returns.
  function watchLogin() {
    const own = generation;
    return () => !disposed && own === generation;
  }

  /** Learn the current login's account while its own socket is up. */
  function noteAccount() {
    const { wsStatus, accountKey } = root.stores.connection.getState();
    if (named && account === null && wsStatus === "connected" && !drafts.getState().unverified)
      account = accountKey;
  }

  /** The account the browser's cookie names now; undefined with no answer. */
  async function probeAccount(): Promise<string | null | undefined> {
    try {
      const { accountKey } = await readVpnCheck(root, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      return accountKey === undefined ? undefined : validAccountKey(accountKey);
    } catch {
      return undefined;
    }
  }

  // While the socket is down nothing says whose cookie a call would carry:
  // ask first, and leave the call unanswered unless it is still this login's.
  function own<A extends unknown[], T>(call: (...args: A) => Promise<DraftCallResult<T>>) {
    return (...args: A): Promise<DraftCallResult<T>> => {
      if (!named || root.stores.connection.getState().wsStatus === "connected")
        return call(...args);
      const active = watchLogin();
      return probeAccount().then((key) =>
        active() && account !== null && key === account
          ? call(...args)
          : { ok: false, status: 0, body: {} },
      );
    };
  }
  const api: DraftApi = {
    list: own(calls.list),
    get: own(calls.get),
    save: own(calls.save),
    upload: own(calls.upload),
    remove: own(calls.remove),
    bind: own(calls.bind),
  };

  const key = () => crypto.randomUUID();
  /** The host said something of a message whose save was not answered yet: it stored that save first. */
  function savedBefore(requestId: string) {
    const command = commands.get(requestId);
    command?.answer({
      ok: true,
      value: { revision: command.revision, updatedAt: Date.now() },
    });
  }
  /** No answer will come for the saves on this socket. */
  function commandsLost() {
    for (const { answer } of [...commands.values()]) answer({ ok: false, status: 0, body: {} });
  }

  const live = () => !disposed && drafts.getState().supported === true;

  // A pending save can be the only copy of an edit outside memory. Let
  // writes and their retries finish even if the user switches away.
  function schedule(draftId: string, delay = SAVE_DELAY_MS) {
    if (!live()) return;
    clearTimeout(timers.get(draftId));
    timers.set(
      draftId,
      setTimeout(() => {
        timers.delete(draftId);
        void sync(draftId);
      }, delay),
    );
  }

  /**
   * A send's snapshot step (#3155): saved at once, without waiting for a
   * timer, so pressing Send reaches the host as directly as the frame did
   * before snapshots. Only send steps use it; typing keeps its pause and
   * retries keep their backoff.
   */
  function soon(draftId: string) {
    if (!live()) return;
    clearTimeout(timers.get(draftId));
    timers.delete(draftId);
    const current = watchLogin();
    queueMicrotask(() => {
      if (current()) void sync(draftId);
    });
  }

  function backoff(draftId: string) {
    const n = failures.get(draftId) ?? 0;
    failures.set(draftId, n + 1);
    schedule(draftId, RETRY_MS[Math.min(n, RETRY_MS.length - 1)]);
  }

  /** The draft needs a call: different from what the host acknowledged, or owed a bind or a delete. */
  function owed(d: ComposerDraft): boolean {
    if (d.deviceOnly || d.conflict) return false;
    // A refused edit waits for the next change, whoever makes it (#4566).
    if (d.failure?.kind === "refused") {
      if (d.failure.edit === d.edit) return false;
    } else if (d.failure && d.failure.kind !== "unsaved") return false;
    if (d.bind) return true;
    // A snapshot's send is out: a save made meanwhile would list it again,
    // and the host would refuse it once the acceptance releases it (#3733). It waits.
    if (sendingSnapshot(d.draftId)) return false;
    if (!hasContent(d) && !holdsSnapshots(d))
      return (d.host !== null || d.uncertain) && !held(d.draftId);
    // Only originals this id cannot bind (#4566): the save would be empty,
    // and the host refuses an empty one. It waits for content or a file
    // chosen again; what the host still holds of it (older text, deleted
    // snapshots) is deleted there.
    // Only after a change here: a draft restored clean (its device record keeps no snapshots) is not emptied.
    if (!saveable(d))
      return (d.host !== null ? d.host.edit !== d.edit : d.uncertain) && !held(d.draftId);
    return d.host === null || d.host.edit !== d.edit;
  }

  /** What a save of this draft would list: anything beyond originals carried from another id or gone. */
  function saveable(d: ComposerDraft): boolean {
    // Local snapshots only: the host's copy of ones deleted here is not content to save.
    return (
      d.text.length > 0 ||
      d.attachments.length > 0 ||
      bindableFiles(d).length > 0 ||
      savedSnapshots(d).length > 0
    );
  }

  /**
   * Count a 400 for this edit (#4566). True while one recovery may still be
   * tried; otherwise the edit is marked refused and nothing is sent again
   * until the content changes.
   */
  function mayRecover(
    draftId: string,
    edit: number,
    body: { message?: string },
    kind: RefusalKind,
  ): boolean {
    const last = refusals.get(draftId);
    const entry = last?.edit === edit ? last : { edit, counts: {} };
    const count = (entry.counts[kind] ?? 0) + 1;
    refusals.set(draftId, { ...entry, counts: { ...entry.counts, [kind]: count } });
    if (count < MAX_REFUSED_CALLS) return true;
    refuse(draftId, edit, body);
    return false;
  }

  /**
   * A recovery that changed the body (some originals left out) made progress:
   * another refusal of the smaller body may recover again. Each one leaves out
   * at least one original, so this ends.
   */
  function progressed(draftId: string, kind: RefusalKind) {
    const last = refusals.get(draftId);
    const count = last?.counts[kind] ?? 0;
    if (last && count > 0)
      refusals.set(draftId, { ...last, counts: { ...last.counts, [kind]: count - 1 } });
  }

  /** Apply what a recovery read found: originals left out, or the edit refused when none is proven. */
  function applyGone(d: ComposerDraft, gone: string[], body: { message?: string }) {
    recoveries.delete(d.draftId);
    if (gone.length === 0) {
      refuse(d.draftId, d.edit, body);
      return;
    }
    drafts.getState().filesGone(d.draftId, gone);
    progressed(d.draftId, "file");
    backoff(d.draftId);
  }

  function refuse(draftId: string, edit: number, body: { message?: string }) {
    refusals.set(draftId, { edit, counts: { other: MAX_REFUSED_CALLS } });
    failures.delete(draftId);
    drafts.getState().saveFailed(draftId, {
      kind: "refused",
      edit,
      reason: String(body.message ?? "") || "No reason given.",
    });
  }

  function sendingSnapshot(draftId: string): boolean {
    const store = drafts.getState();
    return Object.values(store.sends).some(
      (s) => s.snapshotId && s.state === "pending" && store.sendDraftId(s.requestId) === draftId,
    );
  }

  function held(draftId: string): boolean {
    return Object.values(drafts.getState().sends).some(
      (s) =>
        (s.draftId === draftId || drafts.getState().sendDraftId(s.requestId) === draftId) &&
        (s.state === "pending" || s.state === "unconfirmed"),
    );
  }

  gates.set(root.stores, async (requested, requestedSession, run) => {
    const resolve = () => drafts.getState().resolveTarget(requested, requestedSession);
    let target = resolve();
    let saved = false;
    // Nothing may come between the last look and `busy.add`, so no await does.
    while (!disposed) {
      const { draftId } = target;
      const draft = drafts.getState().drafts[draftId];
      const unsaved = draft !== undefined && owed(draft);
      if (
        busy.has(draftId) ||
        sendingSnapshot(draftId) ||
        // Which id its content has next is being asked.
        leaving.has(draftId) ||
        // The host may have stored that save. Its retry finds out.
        (saved && unsaved && unproven.has(draftId))
      )
        await new Promise<void>((again) => gateWaits.add(again));
      // The host has to know first which files this draft lists now.
      else if (!saved && unsaved) {
        saved = true;
        await sync(draftId);
      } else break;
      target = resolve();
    }
    if (disposed) return;
    const { draftId } = target;
    busy.add(draftId);
    gateRuns.add(draftId);
    try {
      await run(target);
    } finally {
      gateRuns.delete(draftId);
      busy.delete(draftId);
      bumpHost(draftId);
      freed();
      const after = drafts.getState().drafts[draftId];
      if (after && owed(after)) schedule(draftId, 0);
    }
  });

  function bumpHost(draftId: string) {
    hostSeq.set(draftId, (hostSeq.get(draftId) ?? 0) + 1);
  }

  // Draft absence can mean a send on another device, or chat deletion. A
  // dirty draft may rotate to an unbound id only after a fresh lifecycle
  // check. Keep its binding while that check is outstanding or inconclusive.
  const { deletions } = root.stores;
  const gated = (key?: string | null) =>
    !!key && (deletions.hidden(key) || deletions.getState().validating.has(key));
  const waiting = (d: ComposerDraft) =>
    deferredReads.has(d.draftId) ||
    draftSessionIds(d).some(gated) ||
    // Words of a closed voice chat are not saved while its deletion is unanswered.
    spokenChats(d).some(deletions.blocked);
  function heldRead(draftId: string, key?: string | null) {
    if (!key || !gated(key)) return false;
    // Keep an id, never the text from an inconclusive lifetime. Ask
    // again after validation, including a refusal of a pending deletion.
    if (!deletions.known(key) || drafts.getState().drafts[draftId]) deferredReads.set(draftId, key);
    return true;
  }
  /** The chat was answered for: the host reads that waited for it are taken again. */
  function releaseReads(key: string) {
    let held = false;
    for (const [id, session] of deferredReads)
      if (session === key) {
        deferredReads.delete(id);
        held = true;
      }
    if (!held) return;
    if (listing) refreshAgain = true;
    else void refresh();
  }
  const leaving = new Set<string>();
  async function missing(draftId: string) {
    const active = watchLogin();
    const d = drafts.getState().drafts[draftId];
    if (!d) return;
    const seq = hostSeq.get(draftId);
    const keys = draftSessionIds(d);
    if (keys.length && hasContent(d) && (d.host?.edit !== d.edit || held(draftId))) {
      leaving.add(draftId);
      await deletions.validate(keys);
      leaving.delete(draftId);
      // After what follows: the calls that wait find the draft under its next id.
      queueMicrotask(freed);
    }
    const current = drafts.getState().drafts[draftId];
    if (
      !active() ||
      !current ||
      hostSeq.get(draftId) !== seq ||
      waiting(current) ||
      current.edit !== d.edit ||
      current.sessionId !== d.sessionId
    )
      return;
    bumpHost(draftId);
    drafts.getState().hostGone(draftId);
  }
  missed.set(root.stores, async (draftId, sessionId) => {
    const active = watchLogin();
    if (sessionId !== null) await deletions.validate([sessionId]);
    if (!active() || gated(sessionId)) return;
    if (drafts.getState().drafts[draftId]) return missing(draftId);
    drafts.getState().hostGone(draftId);
  });
  function retiredResponse(
    draftId: string,
    result: DraftCallResult<unknown>,
    sessionId?: string | null,
  ) {
    if (result.ok || result.status !== 410 || result.body.error !== "DRAFT_CHAT_RETIRED")
      return false;
    const d = drafts.getState().drafts[draftId];
    const key = sessionId ?? d?.host?.sessionId ?? d?.bind?.sessionId ?? d?.sessionId;
    if (key) {
      deletions.retire(
        key.startsWith("dialogue:")
          ? { historyOwnerIds: [key.slice(9)] }
          : { sessionId: key, historyOwnerIds: [] },
      );
    } else if (d) {
      // The response identifies the draft but supplies no chat identity.
      // Refuse the edit without guessing which unrelated chat to close.
      refuse(draftId, d.edit, result.body);
    }
    return true;
  }

  /**
   * A failed call's meaning for the draft. `edit` is the generation the
   * call carried: a size or capacity refusal of an older edit says nothing
   * about the content now, which is tried again instead.
   */
  function failed(
    draftId: string,
    result: Exclude<DraftCallResult<unknown>, { ok: true }>,
    edit?: number,
    save = false,
  ): void {
    if (retiredResponse(draftId, result)) return;
    const body = result.body;
    const store = drafts.getState();
    if (
      (result.status === 413 || result.status === 507) &&
      edit !== undefined &&
      store.drafts[draftId]?.edit !== edit
    ) {
      schedule(draftId, 0);
      return;
    }
    if (result.status === 409 && body.error === "DRAFT_CONFLICT" && body.current) {
      // A revision this tab already accounts for (the host kept the row at
      // the next revision after accepting a snapshot's send): save again over it.
      const known = store.drafts[draftId]?.host?.revision;
      if (store.snapshotsOn && known !== undefined && (body.current as Draft).revision <= known) {
        schedule(draftId, 0);
        return;
      }
      if (!heldRead(draftId, body.current.sessionId))
        store.conflictWith(draftId, body.current as Draft, true);
      return;
    }
    if (result.status === 409 && body.error === "DRAFT_OUTGOING_FULL") {
      // Nothing was stored and nothing sent (rev 5 §2): the new snapshots
      // come back to the composer, and the chat shows the queue-full notice.
      const d = store.drafts[draftId];
      const acked = new Set((d?.host?.snapshots ?? []).map((x) => x.snapshotId));
      const created = savedSnapshots(d)
        .filter((x) => !acked.has(x.snapshotId) && !x.retiring && !x.replaces)
        .map((x) => x.snapshotId);
      if (created.length > 0)
        store.snapshotsRefused(
          draftId,
          created,
          Number(body.limit) || store.limits.maxOutgoingSnapshots || 10,
        );
      else backoff(draftId);
      return;
    }
    if (result.status === 400) {
      const at = edit ?? store.drafts[draftId]?.edit ?? 0;
      const d = store.drafts[draftId];
      if (store.snapshotsOn && d?.host && holdsSnapshots(d)) {
        // The host refused the list: its own may have moved (an acceptance
        // released a snapshot). Read it, and save again from what it holds,
        // once: the same list refused again is not sent again (#4566). A
        // draft the host never stored has no list of its own to read.
        if (mayRecover(draftId, at, body, "list")) {
          reconcile(draftId, at);
        }
        return;
      }
      // Any other 400 is the host's answer to this content as it is (#4566).
      refuse(draftId, at, body);
      return;
    }
    if (result.status === 410 || (result.status === 404 && body.error === "DRAFT_NOT_FOUND")) {
      void missing(draftId);
      for (const id of Object.keys(drafts.getState().drafts))
        if (owed(drafts.getState().drafts[id]!)) schedule(id, 0);
      return;
    }
    if (result.status === 413) {
      store.saveFailed(draftId, {
        kind: "too_large",
        limit: Number(body.limit) || store.limits.maxDraftBytes,
        bound: String(body.bound ?? "draft"),
      });
      return;
    }
    if (result.status === 507) {
      store.saveFailed(draftId, {
        kind: "full",
        limit: Number(body.limit) || store.limits.maxDrafts,
        bound: String(body.bound ?? "drafts"),
      });
      return;
    }
    // No answer at all: the host may have stored it. That is settled before
    // an emptied draft is forgotten (`step`).
    // A save that got no answer may have been stored (#3155): the indicator
    // says it couldn't confirm, and Check again reads what the host holds.
    store.saveFailed(
      draftId,
      save && result.status === 0 ? { kind: "unsaved", lost: true } : { kind: "unsaved" },
      result.status === 0,
    );
    backoff(draftId);
  }

  async function sync(draftId: string): Promise<void> {
    if (!live() || busy.has(draftId)) return;
    if (reconciling.has(draftId)) {
      if (reconciling.get(draftId) === drafts.getState().drafts[draftId]?.edit) return;
      endReconcile(draftId);
    }
    const d = drafts.getState().drafts[draftId];
    if (!d || !owed(d) || waiting(d)) return;
    const active = watchLogin();
    busy.add(draftId);
    try {
      await step(d, active);
    } finally {
      if (active()) {
        busy.delete(draftId);
        drafts.getState().saving(draftId, null);
      }
      freed();
    }
    if (!active()) return;
    const after = drafts.getState().drafts[draftId];
    if (after && owed(after) && !timers.has(draftId)) schedule(draftId, 0);
    flushOrphans();
  }

  async function step(d: ComposerDraft, active: () => boolean): Promise<void> {
    const store = drafts.getState();
    const deviceGeneration = deviceSeq.get(d.draftId) ?? 0;
    const mine = () => active() && deviceGeneration === (deviceSeq.get(d.draftId) ?? 0);
    const current = (result?: DraftCallResult<unknown>, sessionId?: string | null) =>
      mine() && (!result || !retiredResponse(d.draftId, result, sessionId)) && !waiting(d);
    if (d.bind && d.host) {
      const result = await settles(d.draftId, api.bind(d.draftId, d.bind));
      if (!current(result, d.bind.sessionId)) return;
      if (result.ok) {
        bumpHost(d.draftId);
        drafts.getState().bound(d.draftId, result.value.revision);
        return;
      }
      if (result.status === 409 && result.body.error === "DRAFT_NOT_ACCEPTED") {
        drafts.getState().bindFailed(d.draftId);
        return;
      }
      failed(d.draftId, result, d.edit);
      return;
    }
    if (((!hasContent(d) && !holdsSnapshots(d)) || !saveable(d)) && !d.host && d.uncertain) {
      // Emptied after a save that got no answer: ask what the host holds,
      // and delete what it stored, rather than let a refresh bring it back.
      const read = await api.get(d.draftId);
      if (!current(read) || (read.ok && heldRead(d.draftId, read.value.sessionId))) return;
      // The lost save created revision 1. A later one is another device's
      // edit since: never deleted unseen, it is a conflict on the empty draft.
      if (read.ok && read.value.revision > 1) {
        drafts.getState().hostHolds(d.draftId, read.value);
        drafts.getState().conflictWith(d.draftId, read.value, true);
        return;
      }
      if (read.ok) {
        // Send waits while this is out, as for any delete of a draft (#4567).
        drafts.getState().deleting(d.draftId, true);
        const result = await settles(d.draftId, api.remove(d.draftId, read.value.revision)).finally(
          () => {
            if (active()) drafts.getState().deleting(d.draftId, false);
          },
        );
        if (!current(result)) return;
        if (!result.ok && pendingOnHost(d, result)) return;
        if (!result.ok && result.status !== 404 && result.status !== 410) {
          failed(d.draftId, result, d.edit);
          return;
        }
      } else if (read.status !== 404 && read.status !== 410) {
        failed(d.draftId, read, d.edit);
        return;
      }
      bumpHost(d.draftId);
      drafts.getState().removed(d.draftId);
      return;
    }
    const unsettled = unanswered.get(d.draftId);
    const lost = unsettled && (d.host?.revision ?? 0) === unsettled.ifMatch ? unsettled : undefined;
    if (!lost) unanswered.delete(d.draftId);
    if (!lost && ((!hasContent(d) && !holdsSnapshots(d)) || !saveable(d))) {
      if (!d.host) return;
      // Send waits while this is out: a message made now would be one of a draft the host is deleting (#4567).
      drafts.getState().deleting(d.draftId, true);
      const result = await settles(d.draftId, api.remove(d.draftId, d.host.revision)).finally(
        () => {
          if (active()) drafts.getState().deleting(d.draftId, false);
        },
      );
      if (!current(result)) return;
      if (result.ok) {
        bumpHost(d.draftId);
        failures.delete(d.draftId);
        // Its snapshots were the chat's: a slot is free now.
        const full = drafts.getState().outgoingFull;
        if (
          (d.host.snapshots?.length ?? 0) > 0 &&
          full &&
          (full.draftId === d.draftId ||
            (full.sessionId !== null && full.sessionId === d.sessionId))
        )
          drafts.getState().clearOutgoingFull();
        drafts.getState().removed(d.draftId);
        retryFull();
        return;
      }
      if (result.status === 410 || result.status === 404) {
        bumpHost(d.draftId);
        drafts.getState().removed(d.draftId);
        return;
      }
      if (pendingOnHost(d, result)) return;
      // The edit this delete was for: one typed since is not refused by its answer.
      failed(d.draftId, result, d.edit);
      return;
    }
    store.saving(d.draftId, Date.now());
    if (lost) {
      const result = await settles(
        d.draftId,
        api.save(d.draftId, lost.ifMatch, lost.idempotencyKey, lost.body),
      );
      if (!current(result, lost.body.sessionId)) return;
      // Turned away before the draft was looked at: the first try may still have been stored.
      if (!result.ok && turnedAway(result.status)) {
        failed(d.draftId, result, d.edit, true);
        return;
      }
      unanswered.delete(d.draftId);
      if (result.ok) {
        saveAcknowledged(d.draftId, lost, result.value);
        // The draft may have moved on since, or gone with its accepted message.
        retryRefresh();
      }
      // Refused: the host never had it. `sync` goes on with what the draft holds now.
      return;
    }
    // Images first: a save lists only images the host already stores.
    const uploads = new Map(d.uploads);
    for (const attachment of d.attachments) {
      if (uploads.has(attachment)) continue;
      let keys = uploadKeys.get(attachment);
      if (!keys) {
        keys = new Map();
        uploadKeys.set(attachment, keys);
      }
      let k = keys.get(d.draftId);
      if (!k) {
        k = key();
        keys.set(d.draftId, k);
      }
      const result = await api.upload(d.draftId, k, {
        mime: attachment.attachment.mediaType,
        base64: attachment.attachment.data,
        name: attachment.name || null,
      });
      if (!current(result)) return;
      if (!result.ok) {
        failed(d.draftId, result, d.edit);
        return;
      }
      uploads.set(attachment, result.value.attachmentId);
      drafts.getState().uploaded(d.draftId, attachment, result.value.attachmentId);
    }
    // Only originals minted for this id can be bound here (#3155); one
    // carried from another id waits to be chosen again, and is not listed.
    // A refused save's read got no answer: read again rather than send the refused body (#4566).
    const pending = recoveries.get(d.draftId);
    if (pending && pending.edit !== d.edit) recoveries.delete(d.draftId);
    else if (pending) {
      const gone = await goneFiles(d, pending.fileIds);
      if (!current()) return;
      // Changed while the read was out: what it found was about the edit it read for.
      if (drafts.getState().drafts[d.draftId]?.edit !== d.edit) {
        recoveries.delete(d.draftId);
        schedule(d.draftId, 0);
        return;
      }
      if (gone === null) {
        backoff(d.draftId);
        return;
      }
      applyGone(d, gone, pending.body);
      return;
    }
    const fileIds = bindableFiles(d).map((f) => f.file.fileId);
    // The whole snapshot list on every save, once the draft has one (#3588).
    const listed = savedSnapshots(d).length > 0 || (d.host?.snapshots?.length ?? 0) > 0;
    const list = store.snapshotsOn && listed ? snapshotSaveList(d) : null;
    const body = {
      // A save never moves a draft: a bound one stays its host session's until a bind.
      sessionId: d.host ? d.host.sessionId : d.sessionId,
      text: d.text,
      attachmentIds: d.attachments.map((a) => uploads.get(a)!),
      // Listed whenever this revision or the last one binds any, so removing
      // the last original unbinds it; omitted for a host without them.
      ...(fileIds.length > 0 || (d.host?.fileIds?.length ?? 0) > 0 ? { fileIds } : {}),
      ...(list ? { snapshots: list.writes } : {}),
    };
    const ifMatch = d.host?.revision ?? 0;
    const fingerprint = JSON.stringify([ifMatch, body]);
    const previous = saveKeys.get(d.draftId);
    const idempotencyKey = previous?.body === fingerprint ? previous.key : key();
    saveKeys.set(d.draftId, { body: fingerprint, key: idempotencyKey });
    const save: Save = {
      ifMatch,
      idempotencyKey,
      edit: d.edit,
      complete: !list || list.complete,
      body,
      uploads,
    };
    const due = dueSnapshot(d, save);
    // Until its answer is applied, the host may have stored it without this page knowing.
    unanswered.set(d.draftId, save);
    const command = due && saveAndSend(d, due, save, mine);
    const result = await settles(
      d.draftId,
      command ?? api.save(d.draftId, ifMatch, idempotencyKey, body),
    );
    if (!current(result, body.sessionId)) return;
    if (!noVerdict(result)) unanswered.delete(d.draftId);
    if (result.ok) {
      if (!command) saveAcknowledged(d.draftId, save, result.value);
      return;
    }
    // The host's version was too large for the frame that refused the save (#6281): read it.
    if (result.body.currentOmitted) {
      const read = await api.get(d.draftId);
      if (!current(read)) return;
      failed(
        d.draftId,
        read.ok ? { ...result, body: { ...result.body, current: read.value } } : read,
        d.edit,
      );
      return;
    }
    if (result.status === 409 && result.body.error === "DRAFT_KEY_REUSED") {
      saveKeys.delete(d.draftId);
      backoff(d.draftId);
      return;
    }
    const message = String(result.body.message ?? "");
    // An original the host no longer stores for this draft (swept, or never
    // stored under this id): its bytes are not here to upload again, so it
    // is left out and reads as needing to be chosen again (#4566).
    if (
      result.status === 400 &&
      result.body.error === "ATTACHMENT_INVALID" &&
      /no longer available|not stored/i.test(message) &&
      fileIds.length > 0
    ) {
      if (!mayRecover(d.draftId, d.edit, result.body, "file")) return;
      const gone = await goneFiles(d, fileIds);
      if (!current()) return;
      if (drafts.getState().drafts[d.draftId]?.edit !== d.edit) {
        schedule(d.draftId, 0);
        return;
      }
      // The read got no answer: nothing was learned. The next try reads again.
      if (gone === null) {
        recoveries.set(d.draftId, { edit: d.edit, fileIds, body: result.body });
        backoff(d.draftId);
        return;
      }
      applyGone(d, gone, result.body);
      return;
    }
    // An image the host no longer stores (swept, or dropped by another
    // revision): upload again rather than save a list it cannot attach.
    if (result.status === 400 && /attachment/i.test(message)) {
      if (!mayRecover(d.draftId, d.edit, result.body, "image")) return;
      drafts.getState().forgetUploads(d.draftId);
      backoff(d.draftId);
      return;
    }
    failed(d.draftId, result, d.edit, true);
  }

  /** The host stored this save: the draft takes it as acknowledged, and what waited for it goes on. */
  function saveAcknowledged(draftId: string, save: Save, answer: DraftSaveResponse) {
    const { body } = save;
    unanswered.delete(draftId);
    saveKeys.delete(draftId);
    failures.delete(draftId);
    refusals.delete(draftId);
    recoveries.delete(draftId);
    bumpHost(draftId);
    drafts.getState().saved(
      draftId,
      {
        // A Send again swap is two saves: until the second, this is not the whole edit.
        revision: answer.revision,
        edit: save.complete ? save.edit : -1,
        sessionId: body.sessionId,
        attachmentIds: body.attachmentIds,
        ...(body.fileIds ? { fileIds: body.fileIds } : {}),
        ...(body.snapshots ? { snapshots: body.snapshots } : {}),
        updatedAt: answer.updatedAt,
      },
      save.uploads,
    );
    if (body.snapshots) advanceSnapshots(draftId);
  }

  /**
   * The one message this save hands over, if it can go with it (#6281): this
   * save makes its snapshot `dispatched`, and nothing else keeps it here. Two
   * at once keep their order, saved together and then sent one by one.
   */
  function dueSnapshot(d: ComposerDraft, save: Save): ComposerSnapshot | null {
    if (!save.complete || !save.body.snapshots || !canDispatch(d)) return null;
    const due = savedSnapshots(d).filter((s) => s.state === "dispatched" && s.dispatch === "due");
    const [s] = due;
    return due.length === 1 &&
      s &&
      !s.retiring &&
      hostState(d, s)?.state !== "dispatched" &&
      !drafts.getState().sends[s.requestId]
      ? s
      : null;
  }

  /**
   * Save the draft and send the message that save hands over, in one frame
   * (#6281). Null when it could not leave as one: nothing was sent, and the
   * save goes on its own. The promise is the save's answer, already applied.
   */
  function saveAndSend(
    d: ComposerDraft,
    s: ComposerSnapshot,
    save: Save,
    current: () => boolean,
  ): Promise<DraftCallResult<DraftSaveResponse>> | null {
    const frames = snapshotFrames(d.draftId, s);
    if (!frames) return null;
    const correlation = d.sessionId === null ? crypto.randomUUID() : undefined;
    const message = snapshotMessage(d, s, frames);
    const sent = options.send({
      type: "draft_save_and_send",
      draftId: d.draftId,
      ifMatch: save.ifMatch,
      idempotencyKey: save.idempotencyKey,
      save: save.body,
      message: { ...message, ...(correlation ? { draftId: correlation } : {}) },
    });
    if (!sent) return null;
    // The host answers for this message only after it stored the save.
    const revision = save.ifMatch + 1;
    beginSend(d, s, message, frames, { draftId: d.draftId, revision }, correlation);
    return new Promise((resolve) => {
      commands.set(s.requestId, {
        revision,
        answer: (result) => {
          commands.delete(s.requestId);
          if (current()) {
            if (result.ok) saveAcknowledged(d.draftId, save, result.value);
            // Refused, so not sent: the message is due again, and the refusal says what becomes of it.
            else if (result.status !== 0) takeBack(d.draftId, s);
          }
          resolve(result);
        },
      });
    });
  }

  /** A combined send whose save was refused: its message was never sent. */
  function takeBack(draftId: string, s: ComposerSnapshot) {
    const send = drafts.getState().sends[s.requestId];
    if (send) notSent(send);
    drafts.getState().patchSnapshot(draftId, s.snapshotId, { dispatch: "due" }, true);
    drafts.getState().abandonSend(s.requestId);
  }

  /**
   * Which of the originals a refused save listed the host no longer stores
   * for this draft (#4566). The host's draft lists only stored ones: one it
   * bound before and lists no longer is gone. When none is, and the draft
   * holds no snapshot that could be the one refused, every original it does
   * not list is. Null: the read got no answer, so nothing is proven.
   */
  async function goneFiles(d: ComposerDraft, fileIds: readonly string[]): Promise<string[] | null> {
    const active = watchLogin();
    const read = await api.get(d.draftId);
    if (
      !active() ||
      retiredResponse(d.draftId, read) ||
      waiting(d) ||
      (read.ok && heldRead(d.draftId, read.value.sessionId))
    )
      return null;
    // No answer is no evidence; any other refusal of the read proves nothing gone either.
    if (!read.ok && transient(read.status)) return null;
    if (!read.ok && read.status !== 404 && read.status !== 410) return [];
    const listed = new Set(read.ok ? (read.value.files ?? []).map((f) => f.fileId) : []);
    const bound = new Set(d.host?.fileIds ?? []);
    const unlisted = fileIds.filter((id) => !listed.has(id));
    const proven = unlisted.filter((id) => bound.has(id));
    if (proven.length > 0) return proven;
    // A new or changed snapshot's originals may be the refused ones (the host
    // checks only those): they are not the composer's to leave out.
    const acked = new Map((d.host?.snapshots ?? []).map((s) => [s.snapshotId, s.fileIds.join()]));
    return savedSnapshots(d).some(
      (s) => s.files.length > 0 && acked.get(s.snapshotId) !== s.files.map((f) => f.fileId).join(),
    )
      ? []
      : unlisted;
  }

  /**
   * The host refused a snapshot list. Read what it holds: a held or
   * dispatched snapshot it no longer lists was released by its acceptance,
   * the only way one leaves without being returned first.
   */
  /**
   * Re-read a refused list with no save going out meanwhile (#4566). A read
   * that gets no answer is tried again, backing off; the refused list is not
   * sent again until one does.
   */
  /** `edit`: the edit the refused save carried; a newer one is saved as itself. */
  function reconcile(draftId: string, edit: number, tries = 0) {
    // A host that stopped keeping drafts is not asked again.
    if (!live()) {
      endReconcile(draftId);
      return;
    }
    // Refused for an edit already superseded: the newer one is saved instead.
    if (drafts.getState().drafts[draftId]?.edit !== edit) {
      schedule(draftId, 0);
      return;
    }
    const active = watchLogin();
    reconciling.set(draftId, edit);
    void reconcileSnapshots(draftId, edit).then((again) => {
      if (!active() || reconciling.get(draftId) !== edit) return;
      if (again && !disposed && drafts.getState().drafts[draftId]?.edit === edit) {
        reconcileTimers.set(
          draftId,
          visibleTimeout(
            () => {
              reconcileTimers.delete(draftId);
              if (reconciling.get(draftId) === edit) reconcile(draftId, edit, tries + 1);
            },
            RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
          ),
        );
        return;
      }
      reconciling.delete(draftId);
      // A newer edit waited for this re-read: it goes now.
      if (again) schedule(draftId, 0);
    });
  }

  /**
   * A delete the host refused because a message of this draft still waits there (#4567): the host's
   * list comes back, so that message shows with its Cancel and Check again, and saves list it. Not
   * asked to delete again until then. True when handled.
   */
  function pendingOnHost(
    d: ComposerDraft,
    result: Exclude<DraftCallResult<unknown>, { ok: true }>,
  ): boolean {
    if (result.status !== 409 || result.body.error !== "DRAFT_OUTGOING_PENDING") return false;
    bumpHost(d.draftId);
    if (result.body.current) {
      const current = result.body.current as Draft;
      if (!heldRead(d.draftId, current.sessionId))
        drafts.getState().adoptHostSnapshots(d.draftId, current);
    } else refuse(d.draftId, d.edit, result.body);
    return true;
  }

  /** Another version took this id's place: what was refused or being recovered was the old one's (#4566). */
  function forgetVersion(draftId: string) {
    refusals.delete(draftId);
    recoveries.delete(draftId);
    unanswered.delete(draftId);
    endReconcile(draftId);
  }

  function endReconcile(draftId: string) {
    reconciling.delete(draftId);
    reconcileTimers.get(draftId)?.();
    reconcileTimers.delete(draftId);
  }

  /** True when the read got no answer and is owed again. */
  async function reconcileSnapshots(draftId: string, edit: number): Promise<boolean> {
    const seq = hostSeq.get(draftId) ?? 0;
    const active = watchLogin();
    const read = await api.get(draftId);
    if (!active() || (read.ok && heldRead(draftId, read.value.sessionId))) return false;
    // A newer edit took over, or the host's copy changed here meanwhile: this read is stale.
    if (reconciling.get(draftId) !== edit || (hostSeq.get(draftId) ?? 0) !== seq) return false;
    const store = drafts.getState();
    const d = store.drafts[draftId];
    if (!d || waiting(d)) return false;
    if (!read.ok) {
      if (read.status === 404 || read.status === 410) {
        if (!retiredResponse(draftId, read)) await missing(draftId);
        return false;
      }
      // No answer, or a transient refusal: read again. Any other answer is the
      // host's, and the save it refused goes back to its own bound.
      if (transient(read.status)) return true;
      backoff(draftId);
      return false;
    }
    const held = new Set((read.value.snapshots ?? []).map((x) => x.snapshotId));
    for (const s of draftSnapshots(d)) {
      const acked = d.host?.snapshots?.some((x) => x.snapshotId === s.snapshotId);
      if (acked && !held.has(s.snapshotId) && s.state !== "returned") {
        const send = store.sends[s.requestId];
        if (send) drafts.getState().accepted(s.requestId, d.sessionId ?? undefined);
        else drafts.getState().snapshotReleased(draftId, s.requestId);
      }
    }
    const now = drafts.getState().drafts[draftId];
    if (!now?.host) {
      backoff(draftId);
      return false;
    }
    // Saved again over the host's revision, with the host's list as acknowledged, and a snapshot only
    // the host holds (one a reload did not keep here) shown again with its own actions (#4566).
    // Still the refused edit: a new one would lift its bound, and the same list would go again and again.
    bumpHost(draftId);
    drafts.getState().adoptHostSnapshots(draftId, read.value, { sameEdit: true });
    backoff(draftId);
    return false;
  }

  function readyToSend(): boolean {
    const { wsStatus, awaitingFirstFrame } = root.stores.connection.getState();
    return (
      wsStatus === "connected" &&
      !awaitingFirstFrame &&
      root.authLock.state.getState().phase === "active"
    );
  }

  /** Whether a snapshot of this draft may send now: connected, and a new chat's only from its own view. */
  function canDispatch(d: ComposerDraft): boolean {
    if (waiting(d) || !readyToSend()) return false;
    // A conversation still being restored takes no message yet (#1328): it waits, never fails.
    if (d.sessionId !== null && restorationOf(chat.getState())?.sessionId === d.sessionId)
      return false;
    if (d.sessionId !== null) return true;
    const c = chat.getState();
    return (
      c.activeSessionId === null &&
      drafts.getState().fresh === d.draftId &&
      c.pendingDraftId === null
    );
  }

  const hostState = (d: ComposerDraft, s: ComposerSnapshot) =>
    d.host?.snapshots?.find((x) => x.snapshotId === s.snapshotId);

  /**
   * After an acknowledged save: a held snapshot whose files are all stored and
   * bound moves to dispatched, and a dispatched one this tab owes is sent,
   * once, from the revision that holds it (rev 5 §2).
   */
  function advanceSnapshots(draftId: string) {
    const d = drafts.getState().drafts[draftId];
    if (!d || !live() || !drafts.getState().snapshotsOn || !canDispatch(d)) return;
    for (const s of draftSnapshots(d)) {
      const stored = hostState(d, s);
      if (
        s.state === "held" &&
        !s.paused &&
        !s.uploads?.length &&
        stored?.state === "held" &&
        stored.fileIds.length === s.files.length &&
        stored.fileIds.every((id, i) => id === s.files[i]!.fileId)
      ) {
        drafts
          .getState()
          .patchSnapshot(draftId, s.snapshotId, { state: "dispatched", dispatch: "due" });
        soon(draftId);
      }
    }
    const now = drafts.getState().drafts[draftId]!;
    for (const s of draftSnapshots(now)) {
      // One of these may have started the chat the rest wait for (#6269).
      if (!canDispatch(now)) return;
      if (
        s.state === "dispatched" &&
        s.dispatch === "due" &&
        !s.retiring &&
        hostState(now, s)?.state === "dispatched" &&
        !drafts.getState().sends[s.requestId]
      ) {
        const frames = snapshotFrames(draftId, s);
        if (frames) dispatch(now, s, frames);
      }
    }
  }

  /** Its images' frames, which go with it (#3155). Null while one is still made: its settling advances it. */
  function snapshotFrames(draftId: string, s: ComposerSnapshot) {
    const known = knownFiles(s);
    const failed = known.filter((file) => frameOf(root, file)?.state === "failed");
    if (failed.length) {
      frameNotRead(draftId, s, failed);
      return null;
    }
    for (const file of known) ensureFrame(root, file);
    const frames = framesFor(root, known);
    if (frames) frameTries.delete(s.snapshotId);
    return frames;
  }

  const knownFiles = (s: ComposerSnapshot) => s.files.flatMap((f) => (f.file ? [f.file] : []));

  /** Reads of a due snapshot's frames that failed, by snapshot, and the wait before the next. */
  const frameTries = new Map<
    string,
    { draftId: string; tries: number; timer?: ReturnType<typeof setTimeout> }
  >();

  /**
   * A due snapshot's preview could not be read. It is not sent as if it had
   * none: the read is tried again a few times, further apart, and then the
   * message returns unsent and says so (#3987).
   */
  function frameNotRead(draftId: string, s: ComposerSnapshot, failed: readonly AttachmentFile[]) {
    const entry = frameTries.get(s.snapshotId) ?? { draftId, tries: 0 };
    if (entry.timer !== undefined) return;
    if (entry.tries === FRAME_TRIES) {
      frameTries.delete(s.snapshotId);
      drafts.getState().patchSnapshot(draftId, s.snapshotId, {
        state: "returned",
        dispatch: undefined,
        why: {
          kind: "failed",
          reason: `The preview of ${failed[0]!.incomingName || failed[0]!.name} couldn't be read. Edit the message to send it again.`,
        },
      });
      schedule(draftId, 0);
      return;
    }
    entry.timer = setTimeout(
      () => {
        entry.timer = undefined;
        for (const file of failed) ensureFrame(root, file);
      },
      RETRY_MS[entry.tries++],
    );
    frameTries.set(s.snapshotId, entry);
  }

  /** Restored snapshots whose files are being read for the Send that was tapped, each with that tap's own token. */
  const preparing = new Map<string, { draftId: string }>();

  /** The tap ends without a send: the snapshot is as it was, and says why. */
  function stopPreparing(snapshotId: string, reason: string) {
    const tap = preparing.get(snapshotId);
    if (!tap) return;
    preparing.delete(snapshotId);
    drafts
      .getState()
      .patchSnapshot(
        tap.draftId,
        snapshotId,
        { preparing: false, why: { kind: "failed", reason } },
        true,
      );
  }

  /**
   * A restored snapshot names its originals by id alone. Before an explicit
   * send, take the host's records of exactly those originals and make their
   * frames again, then call `send`, once (#3987). Nothing of the message
   * changes until then: a failure, a Cancel, a lost connection or another
   * account leaves it unsent. `unlisted` is called instead when the host no
   * longer has the snapshot as it is here, or one of its files.
   */
  async function prepare(
    draftId: string,
    snapshotId: string,
    send: () => void,
    unlisted: (what: "snapshot" | "file") => void,
  ): Promise<void> {
    const find = () =>
      draftSnapshots(drafts.getState().drafts[draftId]).find((x) => x.snapshotId === snapshotId);
    const tapped = find();
    if (!tapped || preparing.has(snapshotId)) return;
    const tap = { draftId };
    const { state } = tapped;
    const epoch = root.authLock.epoch();
    const active = watchLogin();
    const current = () =>
      active() &&
      preparing.get(snapshotId) === tap &&
      root.authLock.epoch() === epoch &&
      readyToSend() &&
      find()?.state === state;
    /** Ends the tap. False when it is no longer this one's to end. */
    const end = () => {
      const mine = current();
      if (preparing.get(snapshotId) === tap) preparing.delete(snapshotId);
      if (!disposed)
        drafts.getState().patchSnapshot(draftId, snapshotId, { preparing: false }, true);
      return mine;
    };
    preparing.set(snapshotId, tap);
    drafts.getState().patchSnapshot(draftId, snapshotId, { preparing: true, why: undefined }, true);
    if (tapped.files.some((f) => !f.file)) {
      const read = await api.get(draftId);
      if (!current()) return void end();
      // A chat that is being checked, or is deleted, gives no records (#3231).
      if (
        retiredResponse(draftId, read) ||
        (read.ok && heldRead(draftId, read.value.sessionId)) ||
        (!read.ok && read.status !== 404 && read.status !== 410)
      )
        return stopPreparing(snapshotId, FILES_NOT_READ);
      const host = read.ok
        ? read.value.snapshots?.find((x) => x.snapshotId === snapshotId)
        : undefined;
      const ids = find()!.files.map((f) => f.fileId);
      if (host?.state !== state || host.fileIds.join() !== ids.join()) {
        if (end()) unlisted("snapshot");
        return;
      }
      // An older host has no records to give: the originals go as they always have.
      if (host.files) {
        const records = new Map(host.files.map((file) => [file.fileId, file]));
        if (ids.some((id) => !records.has(id))) {
          if (end()) unlisted("file");
          return;
        }
        drafts
          .getState()
          .patchSnapshot(
            draftId,
            snapshotId,
            { files: ids.map((fileId) => ({ fileId, file: records.get(fileId)! })) },
            true,
          );
      }
    }
    const files = knownFiles(find()!);
    for (const file of files) ensureFrame(root, file);
    const made = await framesSettled(files, current);
    if (!current()) return void end();
    if (!made) return stopPreparing(snapshotId, FILES_NOT_READ);
    end();
    send();
  }

  /** The host no longer has the tapped snapshot as it is here: nothing is sent. */
  function movedElsewhere(draftId: string, snapshotId: string): void {
    const why = { kind: "failed" as const, reason: "It was changed on another device." };
    drafts.getState().patchSnapshot(draftId, snapshotId, { why }, true);
  }

  /** Whether every frame of these originals could be made or is known to be impossible. */
  function framesSettled(
    files: readonly AttachmentFile[],
    current: () => boolean,
  ): boolean | Promise<boolean> {
    const settled = (): boolean | null => {
      if (!current()) return false;
      const states = files.map((file) => frameOf(root, file)?.state);
      if (states.includes("failed")) return false;
      if (framesFor(root, files)) return true;
      // One that waits for nothing (a set still open) would wait for ever.
      return states.includes("pending") ? null : false;
    };
    const now = settled();
    if (now !== null) return now;
    return new Promise((resolve) => {
      const stop = subscribeFrames(root, () => {
        const result = settled();
        if (result === null) return;
        stop();
        resolve(result);
      });
    });
  }

  /** The frame a snapshot sends when this tab has none from its Send (a restored one). */
  function frameFor(
    d: ComposerDraft,
    s: ComposerSnapshot,
  ): Extract<ClientMessage, { type: "chat_message" }> {
    return {
      type: "chat_message",
      text: s.text,
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      requestId: s.requestId,
      client: detectClientEnvironment(),
      source: "typed",
    };
  }

  /**
   * A snapshot's message: its text, its files and its draft's chat. The revision that holds it is
   * added by whoever knows it.
   */
  function snapshotMessage(d: ComposerDraft, s: ComposerSnapshot, frames: Frames) {
    const {
      draftRef: _r,
      attachmentRefs: _a,
      draftId: _c,
      attachments: _f,
      ...template
    } = s.message ?? frameFor(d, s);
    const fileIds = s.files.map((f) => f.fileId);
    return {
      ...template,
      type: "chat_message" as const,
      text: s.text,
      // Not of when it was written: a first message sent since may have given the draft its chat (#6269).
      ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      requestId: s.requestId,
      ...(fileIds.length
        ? { attachmentRefs: fileIds.map((fileId) => ({ kind: "attachment" as const, fileId })) }
        : {}),
      // Each image original's frame, naming it (`ChatImageAttachment.fileId`).
      ...(frames.attachments.length ? { attachments: frames.attachments } : {}),
    };
  }

  /** The send as this page keeps it, and its message in the transcript or the queue. */
  function beginSend(
    d: ComposerDraft,
    s: ComposerSnapshot,
    message: Extract<ClientMessage, { type: "chat_message" }>,
    frames: Frames,
    draftRef: DraftRef,
    correlation: string | undefined,
  ) {
    const attachmentFiles = s.files.flatMap((f) =>
      f.file ? [{ file: f.file, lineage: d.draftId }] : [],
    );
    drafts.getState().patchSnapshot(d.draftId, s.snapshotId, { dispatch: "sent" }, true);
    drafts.getState().beginSnapshotSend({
      requestId: s.requestId,
      draftId: d.draftId,
      sessionId: d.sessionId,
      text: s.text,
      attachments: [],
      ...(attachmentFiles.length ? { attachmentFiles } : {}),
      snapshotId: s.snapshotId,
      draftRef,
      message: { ...message, ...(correlation ? { draftId: correlation } : {}) },
    });
    // The transcript draws it as the composer always has: the bubble became the message.
    const previews = framePreviews(frames.attachments, attachmentFiles);
    const c = chat.getState();
    const key = d.sessionId;
    const buffer = key === null ? c.draft : c.buffers[key];
    // An open edit of a follow-up keeps the queue waiting with no turn running (#6571).
    const queues =
      (buffer?.isStreaming ?? false) ||
      (key !== null && root.stores.followUp.getState().waiting[key] !== undefined);
    const source = message.source ?? "typed";
    if (queues && key !== null && root.stores.connection.getState().followUpQueue) {
      root.stores.followUp.getState().addLocal(key, {
        requestId: s.requestId,
        text: s.text,
        source,
        ...(previews.length ? { attachments: previews } : {}),
        ...(attachmentFiles.length ? { attachmentFiles: attachmentFiles.map((f) => f.file) } : {}),
        ...(message.thinkingLevel !== undefined ? { thinkingLevel: message.thinkingLevel } : {}),
        queuedAt: Date.now(),
      });
    } else {
      c.addUserMessage(
        key,
        s.text,
        source,
        previews.length ? previews : undefined,
        {
          requestId: s.requestId,
          ...(message.thinkingLevel !== undefined ? { thinkingLevel: message.thinkingLevel } : {}),
        },
        undefined,
        attachmentFiles.length ? attachmentFiles.map((f) => f.file) : undefined,
      );
    }
    if (!queues) c.startAssistantMessage(key, undefined, s.requestId);
    if (correlation) c.startDraftTurn(correlation);
  }

  /** Send a dispatched snapshot's message, from the revision that holds it. */
  function dispatch(d: ComposerDraft, s: ComposerSnapshot, frames: Frames) {
    const draftRef = { draftId: d.draftId, revision: d.host!.revision };
    const message = { ...snapshotMessage(d, s, frames), draftRef };
    const correlation = d.sessionId === null ? crypto.randomUUID() : undefined;
    beginSend(d, s, message, frames, draftRef, correlation);
    const sent = options.send({ ...message, ...(correlation ? { draftId: correlation } : {}) });
    if (!sent) {
      const send = drafts.getState().sends[s.requestId];
      if (send) notSent(send);
      drafts.getState().sendFailed(s.requestId);
    }
  }

  /** Orphans whose delete got no answer, waiting for their next try. */
  const orphanRetries = new Map<
    string,
    {
      orphan: { draftId: string; revision: number };
      tries: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  /** Orphans whose delete is out: a list taken meanwhile still shows them, and is not believed. */
  const deleting = new Set<string>();

  function removeOrphan(orphan: { draftId: string; revision: number }, tries = 0) {
    // A read of it begun before this delete is stale whatever the delete's answer.
    bumpHost(orphan.draftId);
    deleting.add(orphan.draftId);
    const active = watchLogin();
    void api.remove(orphan.draftId, orphan.revision).then((result) => {
      if (!active()) return;
      bumpHost(orphan.draftId);
      orphanRetries.delete(orphan.draftId);
      if (result.ok || !transient(result.status)) deleting.delete(orphan.draftId);
      // An outstanding deletion must reach the host even if the tab hides,
      // or the removed draft could reappear on another device. A conflict means
      // another device changed it since: it is theirs, and the next list shows it.
      if (!result.ok && transient(result.status)) {
        const timer = setTimeout(
          () => removeOrphan(orphan, tries + 1),
          RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
        );
        orphanRetries.set(orphan.draftId, { orphan, tries: tries + 1, timer });
      } else if (result.ok) retryFull();
    });
  }

  function flushOrphans() {
    if (!live()) return;
    for (const orphan of drafts.getState().takeOrphans()) {
      if (!orphanRetries.has(orphan.draftId)) removeOrphan(orphan);
    }
  }

  let refreshRetry: { timer: ReturnType<typeof setTimeout>; tries: number } | null = null;
  /** A list or a read that got no answer, or a transient refusal: ask again, backing off. */
  function retryRefresh() {
    if (disposed || !visible()) return;
    const tries = refreshRetry?.tries ?? 0;
    if (refreshRetry) clearTimeout(refreshRetry.timer);
    refreshRetry = {
      tries: tries + 1,
      timer: setTimeout(
        () => {
          void refresh();
        },
        RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
      ),
    };
  }
  const transient = (status: number) =>
    status === 0 || status >= 500 || status === 401 || status === 403;
  /** Answered, if at all, before the host looked at the draft (507 is the draft store's own). */
  const turnedAway = (status: number) => (transient(status) && status !== 507) || status === 429;

  /** The host's drafts, applied: newer versions restored or raised as conflicts. */
  async function refresh(): Promise<void> {
    if (!live() || listing || !visible()) return;
    const active = watchLogin();
    listing = true;
    try {
      // What this device kept goes back first (#1014), so the host's
      // versions meet it as they would meet the page that wrote it.
      await root.localWork?.restoring();
    } catch {
      /* restoring never rejects; nothing to wait for */
    }
    if (!active()) return;
    if (!visible()) {
      listing = false;
      return;
    }
    const before = new Map(hostSeq);
    try {
      // Warm lists already know most revisions. Do not send unchanged
      // image bodies again just to find out which drafts changed.
      const cold = !Object.values(drafts.getState().drafts).some((draft) => draft.host);
      const result = await api.list(cold);
      if (!active() || !visible()) return;
      if (!result.ok) {
        if (transient(result.status)) retryRefresh();
        return;
      }
      let readFailed = false;
      const listed = new Map(result.value.drafts.map((s) => [s.draftId, s]));
      let freed = false;
      // Gone from the host while nothing here is newer: deleted or sent
      // elsewhere. First, so a draft that replaced it for the same session
      // is restored as itself rather than as a conflict on a draft that is gone.
      const absent = new Map<string, Promise<void>>();
      for (const d of Object.values(drafts.getState().drafts)) {
        if (!d.host || listed.has(d.draftId) || busy.has(d.draftId)) continue;
        if ((hostSeq.get(d.draftId) ?? 0) !== (before.get(d.draftId) ?? 0)) continue;
        const removed = missing(d.draftId);
        if (d.sessionId) absent.set(d.sessionId, removed);
        freed = true;
      }
      // Each read starts once the drafts before it are within reach, and is
      // applied in the host's order, as a read one at a time would be.
      const summaries = result.value.drafts;
      const bodies = new Map(result.value.bodies?.map((body) => [body.draftId, body]));
      const reads: Array<{
        draftId: string;
        seq: number;
        full: Promise<DraftCallResult<Draft>>;
      } | null> = [];
      const read = (summary: (typeof summaries)[number]) => {
        const local = drafts.getState().drafts[summary.draftId];
        if (local?.host && local.host.revision >= summary.revision) return null;
        if (local?.conflict?.sameId && local.conflict.other.revision >= summary.revision)
          return null;
        if (busy.has(summary.draftId) || deleting.has(summary.draftId)) return null;
        // What the host lists may be this page's own unanswered save: that is asked for first.
        if (unanswered.has(summary.draftId)) return null;
        const body = bodies.get(summary.draftId);
        return {
          draftId: summary.draftId,
          seq: hostSeq.get(summary.draftId) ?? 0,
          full:
            body && body.revision === summary.revision && body.sessionId === summary.sessionId
              ? Promise.resolve({ ok: true as const, value: body })
              : api.get(summary.draftId),
        };
      };
      for (let i = 0; i < summaries.length; i++) {
        while (reads.length < summaries.length && reads.length < i + REFRESH_READS)
          reads.push(read(summaries[reads.length]!));
        const out = reads[i];
        if (!out) continue;
        const { draftId, seq } = out;
        const full = await out.full;
        if (!active()) return;
        // Only a replacement for the same chat needs to wait for the missing draft.
        if (full.ok && full.value.sessionId && absent.has(full.value.sessionId))
          await absent.get(full.value.sessionId);
        // A lifecycle check can release this device's newer draft while
        // the host read is in flight. Let its serialized read finish first.
        if (full.ok && active()) await root.localWork?.restoring();
        if (!active() || !visible()) return;
        // Something here changed what the host holds while the read was out
        // (a save, a delete, a send that consumed it): the read is stale.
        if (
          (hostSeq.get(draftId) ?? 0) !== seq ||
          (before.get(draftId) ?? 0) !== seq ||
          busy.has(draftId) ||
          deleting.has(draftId)
        )
          continue;
        if (full.ok) {
          const local = drafts.getState().drafts[draftId];
          if (
            heldRead(draftId, summaries[i]?.sessionId) ||
            heldRead(draftId, full.value.sessionId) ||
            // This device's copy knows the chat it was sent to. The host's
            // may not yet, so it cannot stand in while that chat is checked.
            root.localWork?.deferred?.(draftId).some((key) => heldRead(draftId, key)) ||
            (local && draftSessionIds(local).some((key) => heldRead(draftId, key)))
          )
            continue;
          drafts.getState().restore(full.value);
        } else if (
          !retiredResponse(draftId, full, summaries[i]?.sessionId) &&
          transient(full.status)
        )
          readFailed = true;
      }
      // A draft deleted or sent elsewhere freed a place on the host.
      if (freed) retryFull();
      if (readFailed) retryRefresh();
      else if (refreshRetry) {
        clearTimeout(refreshRetry.timer);
        refreshRetry = null;
      }
    } finally {
      if (active()) {
        listing = false;
        if (refreshAgain) {
          refreshAgain = false;
          void refresh();
        }
      }
    }
    for (const d of Object.values(drafts.getState().drafts)) if (owed(d)) schedule(d.draftId, 0);
  }

  /** Take the optimistic rows of a send out of the transcript: the review block stands for it. */
  function withdraw(send: DraftSend) {
    chat.getState().withdrawSend(send.sessionId, send.requestId);
    root.stores.followUp.getState().dropLocal(send.requestId);
  }

  /**
   * A snapshot's send the host did not take: no new chat comes of it, and
   * the messages after it do not wait for one (#6269).
   */
  function notSent(send: DraftSend) {
    withdraw(send);
    const asked = send.message.draftId;
    if (asked && chat.getState().pendingDraftId === asked) chat.setState({ pendingDraftId: null });
  }

  /** The host accepted a send: its staged tracks are the message's, and a new chat's become its session's. */
  function acceptedTracks(send: DraftSend, sessionId: string | undefined) {
    if (send.tracks) removeTracks(root, send.tracks.key, send.tracks.ids);
    if (send.sessionId === null && sessionId) {
      const origin = drafts
        .getState()
        .originOf(drafts.getState().sendDraftId(send.requestId) ?? send.draftId);
      moveTracks(root, trackKey(null, origin), trackKey(sessionId, origin));
    }
  }

  /** A save was refused for capacity: another draft's deletion may have made room. */
  function retryFull() {
    for (const d of Object.values(drafts.getState().drafts)) {
      if (d.failure?.kind !== "full") continue;
      drafts.getState().saveFailed(d.draftId, { kind: "unsaved" });
      schedule(d.draftId, 0);
    }
  }

  /**
   * A new chat's held first message acts only in its own new chat: if the
   * view shows another (or any session), it opens that one first, as New
   * chat does, so the other's transcript and announcement stay its own.
   */
  function openOwnNewChat(send: DraftSend) {
    const c = chat.getState();
    const draftId = drafts.getState().sendDraftId(send.requestId) ?? send.draftId;
    if (
      c.activeSessionId !== null ||
      drafts.getState().fresh !== draftId ||
      c.pendingDraftId !== null
    ) {
      c.clearMessages();
      drafts.getState().showNewChat(draftId);
    }
  }

  /** Unreceipted sends of the same words that went out after this one. */
  function sentAfter(send: DraftSend) {
    const sends = Object.values(drafts.getState().sends);
    return sends
      .slice(sends.findIndex(({ requestId }) => requestId === send.requestId) + 1)
      .filter(
        (other) =>
          other.sessionId === send.sessionId &&
          other.text === send.text &&
          (other.state === "pending" || other.state === "unconfirmed"),
      ).length;
  }

  /**
   * A send's rows in its transcript, as the composer drew them when it was sent.
   * A replay since can have brought the message already: with its receipt, `turn`,
   * that row is taken then.
   */
  function restoreRows(send: DraftSend, key: string | null, turn?: ReceiptTurn) {
    const c = chat.getState();
    const buffer = key === null ? c.draft : c.buffers[key];
    if (buffer?.messages.some((m) => m.role === "user" && m.requestId === send.requestId)) return;
    // Image originals' frames are the message's own (#3155), drawn from the frame it sent.
    const framed = framePreviews(
      (send.message.attachments ?? []).filter((a) => a.fileId),
      send.attachmentFiles,
    );
    const previews = [
      ...send.attachments.map((a) => ({
        previewUrl: a.previewUrl,
        mediaType: a.attachment.mediaType,
      })),
      ...framed,
    ];
    const { requestId, text } = send;
    const thinking =
      send.message.thinkingLevel !== undefined
        ? { thinkingLevel: send.message.thinkingLevel }
        : undefined;
    const files = send.attachmentFiles?.map((f) => f.file);
    if (
      turn &&
      c.claimUserMessage(key, {
        ...turn,
        requestId,
        text,
        later: sentAfter(send),
        shown: {
          ...thinking,
          ...(previews.length ? { attachments: previews, attachmentCount: previews.length } : {}),
          ...(send.files?.length ? { files: send.files } : {}),
          ...(files?.length ? { attachmentFiles: files } : {}),
        },
      })
    )
      return;
    c.addUserMessage(
      key,
      text,
      send.message.source,
      previews.length ? previews : undefined,
      { requestId, ...thinking },
      send.files?.length ? send.files : undefined,
      files?.length ? files : undefined,
      turn?.turnId,
    );
    if (!(buffer?.isStreaming ?? false)) c.startAssistantMessage(key, undefined, requestId);
  }

  // Changes to a draft's content schedule its save. A change made while one
  // is being handled (adopting a restored snapshot, taking orphans) is
  // handled after it, against the state that one was handled to (#5264):
  // never inside it, where the rest of it would act on a state already gone.
  let handling = false;
  let queued: { state: DraftStoreState; prev: DraftStoreState } | null = null;
  const unsubscribeDrafts = drafts.subscribe((state, prev) => {
    if (handling) {
      queued = { state, prev: queued?.prev ?? prev };
      return;
    }
    handling = true;
    try {
      let next: { state: DraftStoreState; prev: DraftStoreState } | null = { state, prev };
      while (next) {
        queued = null;
        draftsChanged(next.state, next.prev);
        next = queued;
      }
    } finally {
      handling = false;
      queued = null;
    }
  });

  /** Kept for an earlier login: out of view, with its unanswered save still to be asked about. */
  const parked = (state: DraftStoreState, id: string) =>
    Object.values(state.parked).some((work) => work.drafts[id]);

  function draftsChanged(state: DraftStoreState, prev: DraftStoreState) {
    for (const [id, d] of Object.entries(state.drafts))
      if (d.deviceEpoch !== undefined && d.deviceEpoch !== prev.drafts[id]?.deviceEpoch) {
        deviceSeq.set(id, (deviceSeq.get(id) ?? 0) + 1);
        bumpHost(id);
        if (!parked(prev, id)) forgetVersion(id);
        // Its edit count starts again, so the change below may not look like one: it is owed as itself.
        if (owed(d)) schedule(id, 0);
      }
    for (const [id, d] of Object.entries(state.drafts))
      if (!prev.drafts[id] && d.deviceConflict) {
        // The other identity can be a predecessor retired by a send while
        // the native fork was pending. Its outstanding calls still need a fence.
        const sources = new Set([...Object.keys(prev.drafts), d.deviceConflict.otherId]);
        for (const source of sources)
          if (state.resolveId(source) === id || source === d.deviceConflict.otherId) {
            deviceSeq.set(source, (deviceSeq.get(source) ?? 0) + 1);
            bumpHost(source);
            forgetVersion(source);
            // The retained version back under its id may look unchanged by its edit count: it is owed as itself.
            const back = state.drafts[source];
            if (back && owed(back)) schedule(source, 0);
          }
      }
    // A draft forgotten here leaves nothing to recover: an id typed into again is new work.
    for (const id of Object.keys(prev.drafts))
      if (!state.drafts[id] && !parked(state, id)) forgetVersion(id);
    if (!live()) return;
    for (const [id, d] of Object.entries(state.drafts)) {
      const before = prev.drafts[id];
      if (
        before &&
        before.edit === d.edit &&
        before.conflict === d.conflict &&
        before.bind === d.bind &&
        before.host === d.host
      )
        continue;
      // A snapshot change is a send's step: it goes at once, not after a pause in typing.
      const snapshotStep = before?.snapshots !== d.snapshots && d.snapshots !== undefined;
      if (owed(d)) {
        if (snapshotStep) soon(id);
        else schedule(id, d.edit !== before?.edit ? SAVE_DELAY_MS : 0);
      }
    }
    // A send that settled may release a draft that only it was holding, or
    // one whose saves waited for a snapshot's answer.
    if (state.sends !== prev.sends)
      for (const d of Object.values(state.drafts))
        if ((!hasContent(d) || holdsSnapshots(d)) && owed(d)) schedule(d.draftId, 0);
    if (state.snapshotsOn) adoptRestored(state);
    if (state.orphans.length > 0 && state.orphans !== prev.orphans) flushOrphans();
  }

  /**
   * A dispatched snapshot this page did not send (a reload, another tab's):
   * no answer will come for it here, so it reads as unconfirmed, with Check
   * and Send again, and is never sent again by itself (rev 5 §4).
   */
  function adoptRestored(state: ReturnType<typeof drafts.getState>) {
    for (const d of Object.values(state.drafts)) {
      for (const s of draftSnapshots(d)) {
        if (
          s.state !== "dispatched" ||
          s.dispatch ||
          s.retiring ||
          state.sends[s.requestId] ||
          !hostState(d, s)
        )
          continue;
        drafts.getState().beginSnapshotSend({
          requestId: s.requestId,
          draftId: d.draftId,
          sessionId: d.sessionId,
          text: s.text,
          attachments: [],
          snapshotId: s.snapshotId,
          draftRef: null,
          message: s.message ?? frameFor(d, s),
          unconfirmedAs: "disconnected",
        });
      }
    }
  }

  /** Every send still waiting is held for review: nothing will answer for it now. */
  function holdPending(reason: "disconnected" | "uncorrelated", only?: string) {
    for (const requestId of drafts.getState().unconfirmed(reason, only)) {
      const send = drafts.getState().sends[requestId];
      if (send) withdraw(send);
    }
  }

  const unfollowSends = followSends(root.stores);
  // Silence from the host about a send: the socket closed.
  const unsubscribeConnection = root.stores.connection.subscribe((state, prev) => {
    if (prev.wsStatus === "connected" && state.wsStatus !== "connected") {
      commandsLost();
      for (const id of [...preparing.keys()]) stopPreparing(id, FILES_NOT_READ);
      holdPending("disconnected");
    }
    noteAccount();
    if (
      (prev.wsStatus !== "connected" || prev.awaitingFirstFrame) &&
      state.wsStatus === "connected" &&
      !state.awaitingFirstFrame
    )
      advanceAll();
  });
  // A new chat's snapshot sends only from its own view: it waits until shown.
  const unsubscribeView = chat.subscribe((state, prev) => {
    if (
      state.activeSessionId !== prev.activeSessionId ||
      state.pendingDraftId !== prev.pendingDraftId ||
      restorationOf(state) !== restorationOf(prev)
    )
      advanceAll();
  });
  function advanceAll() {
    if (drafts.getState().snapshotsOn)
      for (const id of Object.keys(drafts.getState().drafts)) advanceSnapshots(id);
  }
  // A frame a due snapshot waited for has settled.
  const unsubscribeFrames = subscribeFrames(root, () => {
    if (!disposed) advanceAll();
  });

  /**
   * The queue-full notice (#3155) clears when this tab frees a slot, and
   * otherwise from a host read: the chat's drafts are listed, and each one of
   * that chat is read for its snapshots. Reads only, never a save; it runs
   * only while the notice shows and the tab is visible, every
   * FULL_RECHECK_MS, and at once on focus, `online` and hello.
   */
  let fullTimer: ReturnType<typeof setTimeout> | null = null;
  let fullChecking = false;
  const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
  function scheduleFullCheck() {
    if (fullTimer) {
      clearTimeout(fullTimer);
      fullTimer = null;
    }
    if (disposed || !drafts.getState().outgoingFull || !visible()) return;
    fullTimer = setTimeout(() => {
      fullTimer = null;
      void recheckFull();
    }, FULL_RECHECK_MS);
  }
  async function recheckFull(): Promise<void> {
    const full = drafts.getState().outgoingFull;
    if (disposed || !full || fullChecking || !visible() || !live()) {
      scheduleFullCheck();
      return;
    }
    const active = watchLogin();
    fullChecking = true;
    try {
      const listed = await api.list();
      if (!active() || !visible() || gated(full.sessionId)) return;
      if (drafts.getState().outgoingFull !== full) return;
      if (!listed.ok) return;
      const ids = listed.value.drafts
        .filter(
          (x) =>
            x.draftId === full.draftId ||
            (full.sessionId !== null && x.sessionId === full.sessionId),
        )
        .map((x) => x.draftId);
      let count = 0;
      for (const id of ids) {
        const read = await api.get(id);
        if (!active() || !visible() || gated(full.sessionId)) return;
        if (drafts.getState().outgoingFull !== full) return;
        // A draft gone since the list holds nothing; any other failure proves nothing.
        if (!read.ok) {
          if (retiredResponse(id, read, full.sessionId)) return;
          if (read.status === 404 || read.status === 410) continue;
          return;
        }
        if (gated(read.value.sessionId)) return;
        count += read.value.snapshots?.length ?? 0;
      }
      if (count < full.limit) drafts.getState().clearOutgoingFull();
    } finally {
      if (active()) {
        fullChecking = false;
        scheduleFullCheck();
      }
    }
  }
  const unsubscribeFull = drafts.subscribe((state, prev) => {
    if (state.outgoingFull !== prev.outgoingFull) scheduleFullCheck();
    // Either may be what a gate call waits for.
    if (state.sends !== prev.sends || state.drafts !== prev.drafts) freed();
  });
  const onFocus = () => {
    if (drafts.getState().outgoingFull) void recheckFull();
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onFocus);

  const onVisible = () => {
    if (document.visibilityState === "visible") {
      void refresh();
      if (drafts.getState().outgoingFull) void recheckFull();
    } else {
      // Foreground return starts one fresh list, superseding any read retry.
      if (refreshRetry) clearTimeout(refreshRetry.timer);
      refreshRetry = null;
      scheduleFullCheck();
    }
  };
  const onOnline = () => {
    void refresh();
    if (drafts.getState().outgoingFull) void recheckFull();
    for (const d of Object.values(drafts.getState().drafts)) if (owed(d)) schedule(d.draftId, 0);
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);

  function resetCalls() {
    // The socket they went out on is gone, or this client is.
    commandsLost();
    generation++;
    listing = false;
    refreshAgain = false;
    deferredReads.clear();
    fullChecking = false;
    if (fullTimer) clearTimeout(fullTimer);
    if (!disposed)
      for (const id of busy) {
        drafts.getState().saving(id, null);
        drafts.getState().deleting(id, false);
      }
    for (const id of busy) if (!gateRuns.has(id)) busy.delete(id);
    freed();
    deleting.clear();
    reconciling.clear();
    // Not `unanswered`: a draft that outlives the login still owes the host that question.
    saveKeys.clear();
    refusals.clear();
    for (const stop of reconcileTimers.values()) stop();
    reconcileTimers.clear();
    recoveries.clear();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const retry of orphanRetries.values()) clearTimeout(retry.timer);
    if (refreshRetry) clearTimeout(refreshRetry.timer);
    orphanRetries.clear();
    refreshRetry = null;
    // While their drafts are still here: a tap of the earlier login sends nothing for the next.
    if (!disposed) for (const id of [...preparing.keys()]) stopPreparing(id, FILES_NOT_READ);
    preparing.clear();
    for (const { timer } of frameTries.values()) clearTimeout(timer);
    frameTries.clear();
    clearTimeout(verifyTimer);
  }

  /**
   * Another sign-in. It can be the same person: every sign-in mints a new
   * principal. A draft with no chat has nothing to check it against, so the
   * earlier login's leave the page's view, and are neither saved nor sent,
   * until that login returns or a fresh probe names the same account.
   */
  function changeLogin(next: string | null, all: boolean) {
    const previous = principal;
    const orphans = [...orphanRetries.values()].map((r) => r.orphan);
    principal = next;
    resetCalls();
    if (!named) {
      named = next !== null;
      noteAccount();
      return;
    }
    // Words still being heard are the earlier login's, as is its last edit on this device.
    parkDictation(root.stores);
    root.localWork?.loginChanged?.();
    // Before their drafts go: photos without a draft would read as sent.
    parkPhotos(root, previous ?? "", all);
    for (const send of Object.values(drafts.getState().sends))
      if (send.sessionId === null) withdraw(send);
    if (chat.getState().activeSessionId === null) {
      // The empty view is the next login's; the draft it showed keeps its place for this one.
      const { fresh } = drafts.getState();
      chat.getState().clearMessages();
      drafts.getState().showNewChat(fresh);
    }
    const known = drafts.getState().parked[next ?? ""]?.account ?? null;
    const back = drafts.getState().switchLogin(previous, next, { account, all, orphans });
    parkTracks(root, previous ?? "", all);
    parkFiles(root, previous ?? "", all);
    returned(back);
    account = known;
    if (known !== null) return showAccount(known);
    // After the frame that named the login: a probe begun during it would be the earlier login's.
    const current = watchLogin();
    queueMicrotask(() => {
      if (current()) void verifyAccount();
    });
  }

  function showAccount(key: string | null) {
    const { connection } = root.stores;
    if (connection.getState().accountKey !== key)
      connection.getState().setVpnStatus("connected", key);
  }

  /** A frame's login: its hello's, or none on a host too old to name one. */
  function login(msg: ServerMessage) {
    const next = msg.type === "server_hello" ? msg : undefined;
    if (disposed || principal === (next?.principalKey ?? null)) return;
    changeLogin(next?.principalKey ?? null, next?.capabilities?.chatDeletion !== true);
  }

  function returned(logins: readonly string[]) {
    for (const login of logins) {
      unparkTracks(root, login);
      unparkFiles(root, login);
      unparkPhotos(root, login);
    }
  }

  /** Which account this login is: asked after the login changed, so no earlier probe answers it. */
  async function verifyAccount(tries = 0): Promise<void> {
    const active = watchLogin();
    const key = await probeAccount();
    if (!active()) return;
    if (key === undefined) {
      // Also while hidden: this login's saves and sends wait for the answer.
      verifyTimer = setTimeout(
        () => void verifyAccount(tries + 1),
        RETRY_MS[Math.min(tries, RETRY_MS.length - 1)],
      );
      return;
    }
    account = key;
    showAccount(key);
    // A login with no account can own nothing kept here.
    if (key === null) return;
    returned(drafts.getState().accountVerified(key));
    // Nothing else sends what came due before this answer.
    advanceAll();
    void refresh();
  }

  return {
    validated(key: string) {
      releaseReads(key);
      for (const d of Object.values(drafts.getState().drafts))
        if ([...draftSessionIds(d), ...spokenChats(d)].includes(key)) {
          if (owed(d)) schedule(d.draftId, 0);
          advanceSnapshots(d.draftId);
        }
    },
    /** Returns every id the chat's drafts had. */
    retire(key: string): ReadonlySet<string> {
      const gone = new Set(drafts.getState().retire(key));
      for (const id of gone) {
        deferredReads.delete(id);
        bumpHost(id);
        deviceSeq.set(id, (deviceSeq.get(id) ?? 0) + 1);
        clearTimeout(timers.get(id));
        timers.delete(id);
        endReconcile(id);
        for (const map of [failures, refusals, recoveries, saveKeys, unanswered]) map.delete(id);
      }
      for (const [id, tap] of preparing) if (gone.has(tap.draftId)) preparing.delete(id);
      for (const [id, { draftId, timer }] of frameTries)
        if (gone.has(draftId)) {
          clearTimeout(timer);
          frameTries.delete(id);
        }
      // Only this device tied these to the chat. The host's copies are not part of it.
      releaseReads(key);
      return gone;
    },
    /** Whether a host has named a login here: a later socket may be another one's. */
    named: () => named,
    /** The login a new socket named, before anything is sent on it. */
    login,
    /** The host's hello: whether it keeps drafts, and its limits. */
    hello(msg: Extract<ServerMessage, { type: "server_hello" }>): void {
      if (disposed) return;
      login(msg);
      const supported = msg.capabilities?.sessionDrafts === true;
      // Composer originals need durable drafts to bind them (#3155, design §9).
      const files =
        supported && msg.capabilities?.[COMPOSER_FILES_CAPABILITY] === true
          ? (msg.attachmentLimits ?? null)
          : null;
      const limits = supported
        ? (msg.sessionDraftLimits as SessionDraftLimits | undefined)
        : undefined;
      // Durable snapshots need a host that says it keeps them, and request receipts to settle them (#3155).
      const snapshots =
        files !== null &&
        typeof limits?.maxOutgoingSnapshots === "number" &&
        msg.capabilities?.chatRequestAck === true;
      drafts.getState().setSupport(supported, limits, files, snapshots);
      if (!supported) return;
      failures.clear();
      // A new connection is new evidence: what was full may have room now.
      retryFull();
      void refresh();
      for (const d of Object.values(drafts.getState().drafts)) if (owed(d)) schedule(d.draftId, 0);
      if (drafts.getState().outgoingFull) void recheckFull();
      // Due under a login or a host that could not send it until this answer.
      advanceAll();
    },

    /**
     * An `error` frame. One that names no request and is a frame-level
     * refusal may have been any send's: every waiting send is held. One that
     * names its request settles only that one, through `receipt`.
     */
    error(msg: Extract<ServerMessage, { type: "error" }>): void {
      if (!msg.requestId && UNCORRELATED.includes(msg.code)) {
        commandsLost();
        holdPending("uncorrelated");
      }
    },

    /** What the save of a combined send came to (#6281). Its message is answered on its own. */
    saveReceipt(msg: Extract<ServerMessage, { type: "draft_save_receipt" }>): void {
      const command = commands.get(msg.requestId);
      if (!command) return;
      if (msg.status === 200 && msg.saved) {
        command.answer({ ok: true, value: msg.saved });
        // The host had this command already: no answer to its message will come here.
        if (msg.repeated) holdPending("uncorrelated", msg.requestId);
      } else
        command.answer({
          ok: false,
          status: msg.status,
          body: { ...msg.error, ...(msg.currentOmitted ? { currentOmitted: true } : {}) },
        });
    },

    /** A queue report names requests the host holds: each was accepted. They stay pending pills, not rows. */
    queued(msg: Extract<ServerMessage, { type: "session_queue" }>): void {
      const ids = [...msg.followUps.map((f) => f.requestId), msg.started?.requestId].filter(
        (id): id is string => Boolean(id),
      );
      for (const requestId of ids) {
        savedBefore(requestId);
        const send = drafts.getState().sends[requestId];
        if (!send || send.state === "accepted" || send.state === "refused") continue;
        // Held, its pending entry withdrawn: back as this page's own, so the
        // report draws the full text and images it kept, not the host's summary.
        if (
          send.state === "unconfirmed" &&
          !root.stores.followUp
            .getState()
            .local[msg.sessionId]?.some((l) => l.requestId === requestId)
        ) {
          root.stores.followUp.getState().addLocal(msg.sessionId, {
            requestId,
            text: send.text,
            source: send.message.source ?? "typed",
            ...(send.attachments.length
              ? {
                  attachments: send.attachments.map((a) => ({
                    previewUrl: a.previewUrl,
                    mediaType: a.attachment.mediaType,
                  })),
                }
              : {}),
            ...(send.files?.length ? { files: send.files } : {}),
            ...(send.attachmentFiles?.length
              ? { attachmentFiles: send.attachmentFiles.map((f) => f.file) }
              : {}),
            ...(send.message.thinkingLevel !== undefined
              ? { thinkingLevel: send.message.thinkingLevel }
              : {}),
            queuedAt: send.sentAt,
          });
        }
        bumpHost(send.draftId);
        drafts.getState().accepted(requestId, msg.sessionId);
        acceptedTracks(send, msg.sessionId);
      }
    },

    /** A host frame that names a chat request: it accepted or refused exactly that one. */
    receipt(
      requestId: string,
      state: "accepted" | "refused",
      sessionId: string | undefined,
      reason?: string,
      turn: ReceiptTurn = {},
    ): boolean {
      savedBefore(requestId);
      const send = drafts.getState().sends[requestId];
      if (!send) return false;
      if (state === "accepted") {
        const below = sentBelow(root.stores, requestId);
        // What the host holds for that draft changed: a read begun before this is stale.
        bumpHost(send.draftId);
        drafts.getState().accepted(requestId, sessionId);
        acceptedTracks(send, sessionId);
        // Consuming a saved draft frees a place on the host.
        if (send.draftRef) retryFull();
        // Accepted after all: its rows come back before the turn's frames do.
        if (send.state === "unconfirmed")
          restoreRows(send, sessionId ?? send.sessionId, { ...turn, below });
      } else {
        drafts.getState().refused(requestId, reason);
        // Its bubble says it was not sent: the transcript does not say it twice.
        if (send.snapshotId) notSent(send);
      }
      return true;
    },

    /** Send again: the same snapshot, under a new request id. */
    resend(requestId: string): boolean {
      if (!readyToSend()) return false;
      const store = drafts.getState();
      const nextRequestId = crypto.randomUUID();
      const held = store.sends[requestId];
      if (!held || held.state !== "unconfirmed") return false;
      if (held.sessionId === null) openOwnNewChat(held);
      options.noteTurnSend?.(nextRequestId);
      const next = drafts.getState().resend(requestId, nextRequestId);
      if (!next) return false;
      // The session's tracker waits on the request now sent, not the one replaced.
      root.stores.trackers.getState().rekeyRequest(requestId, nextRequestId);
      restoreRows(next, next.sessionId);
      const correlation = next.sessionId ? undefined : chat.getState().startDraftTurn();
      const message = { ...next.message, ...(correlation ? { draftId: correlation } : {}) };
      const sent = options.send(message);
      // Nothing left: like a closed socket, every send still waiting is held.
      if (!sent) holdPending("disconnected");
      return sent;
    },

    /** Edit: the held send's text and images go back into its own draft, in its own view. */
    edit(requestId: string): void {
      const held = drafts.getState().sends[requestId];
      if (!held || held.state !== "unconfirmed") return;
      if (held.sessionId === null) openOwnNewChat(held);
      drafts.getState().editSend(requestId);
    },

    /**
     * Check again: the session's recovery envelope says whether the host
     * accepted this request. A first message has no session to ask about.
     */
    async check(requestId: string): Promise<void> {
      const send = drafts.getState().sends[requestId];
      if (!send || send.state !== "unconfirmed") return;
      const sessionId = send.sessionId;
      if (!sessionId || root.stores.trackers.getState().recoverySupported !== true) {
        drafts
          .getState()
          .setChecked(requestId, "cant_check", sessionId ? "host too old" : "no session yet");
        return;
      }
      drafts.getState().setChecked(requestId, "checking");
      const active = watchLogin();
      const result = await root.api.sessionRecovery(sessionId, {
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (!active() || gated(sessionId)) return;
      const current = drafts.getState().sends[requestId];
      if (!current || current.state !== "unconfirmed") return;
      if (!result.ok) {
        const reason =
          result.reason === "host_too_old"
            ? "host too old"
            : result.reason === "session_not_found"
              ? "session not found"
              : result.reason === "unauthorized"
                ? "not authorized"
                : "host unreachable";
        drafts.getState().setChecked(requestId, "cant_check", reason);
        return;
      }
      if (result.recovery.latest.requestId === requestId) {
        bumpHost(current.draftId);
        drafts.getState().accepted(requestId, sessionId);
        acceptedTracks(current, sessionId);
        root.stores.trackers.getState().accepted([requestId]);
        // It is a normal turn: the transcript reads it from the host.
        options.send({ type: "session_resume", sessionId });
        return;
      }
      // No acceptance on record at all: this request was not accepted. The
      // snapshot returns, and Edit or Delete… are offered (rev 5 §2).
      if (current.snapshotId && result.recovery.revision === 0) {
        drafts.getState().refused(requestId);
        const draftId = drafts.getState().sendDraftId(requestId) ?? current.draftId;
        drafts
          .getState()
          .patchSnapshot(
            draftId,
            current.snapshotId,
            { why: { kind: "failed", reason: "The brain has no record of it." } },
            true,
          );
        return;
      }
      // Another request is the latest: this one may have been accepted
      // before it, or never. That proves neither (D52 §6 names only the latest).
      drafts.getState().setChecked(requestId, "cant_check", "the host's latest is another message");
    },

    /**
     * Send again for a snapshot's send: a new request replaces it. The old
     * snapshot is returned and then left out as its successor is created,
     * so the swap never needs a free slot; only then is the new one sent.
     */
    resendSnapshot(requestId: string, prepared = false): boolean {
      if (!readyToSend()) return false;
      const store = drafts.getState();
      const send = store.sends[requestId];
      if (!send?.snapshotId || send.state !== "unconfirmed") return false;
      const draftId = store.sendDraftId(requestId) ?? send.draftId;
      const { snapshotId } = send;
      const lost = draftSnapshots(store.drafts[draftId]).find((s) => s.snapshotId === snapshotId);
      // Restored: its images' previews are made again before the new request goes (#3987).
      if (!prepared && lost && lost.gone === undefined && lost.files.some((f) => !f.file)) {
        const again = () => void this.resendSnapshot(requestId, true);
        void prepare(draftId, snapshotId, again, (what) => {
          if (what === "snapshot") {
            movedElsewhere(draftId, snapshotId);
            // One the host has released was accepted: this read settles that too.
            return reconcile(draftId, drafts.getState().drafts[draftId]!.edit);
          }
          // Nothing was sent, so the first request is still the one to settle: a late acceptance or Check does.
          const reason =
            "One of its files is no longer stored here, so it wasn't sent again. Check whether it was sent before.";
          drafts
            .getState()
            .patchSnapshot(draftId, snapshotId, { why: { kind: "failed", reason } }, true);
        });
        return true;
      }
      // The chat the lost one may have started is no longer waited for here (#6269).
      if (send.sessionId === null && drafts.getState().drafts[draftId]?.sessionId === null)
        openOwnNewChat(send);
      const nextRequestId = crypto.randomUUID();
      options.noteTurnSend?.(nextRequestId);
      const { draftRef: _r, attachmentRefs: _a, ...template } = send.message;
      store.resendSnapshot(draftId, send.snapshotId, {
        snapshotId: crypto.randomUUID(),
        requestId: nextRequestId,
        message: { ...template, requestId: nextRequestId },
      });
      // Its files went with a draft the host no longer has: it is the reader's again, unsent (#6771).
      const replaced = draftSnapshots(drafts.getState().drafts[draftId]).some(
        (s) => s.requestId === nextRequestId,
      );
      if (replaced) root.stores.trackers.getState().rekeyRequest(requestId, nextRequestId);
      // The old request is abandoned here: an answer for it now finds nothing.
      drafts.getState().abandonSend(requestId);
      if (replaced) schedule(draftId, 0);
      return replaced;
    },

    /**
     * Check again for a draft save whose answer was lost (#3155, rev 5 §1):
     * one read of the draft, never a save. When the host's revision is the
     * one that save would have made, with the same text, images, original
     * bindings and snapshot list, the host stored it, and the draft takes it
     * as acknowledged. Anything else changes nothing here; the save's own
     * retries go on as before.
     */
    async checkSave(
      draftId: string,
    ): Promise<"saved" | "not_saved" | "changed" | "unreachable" | "none"> {
      const attempt = unanswered.get(draftId);
      if (!attempt || disposed) return "none";
      const seq = hostSeq.get(draftId) ?? 0;
      const active = watchLogin();
      const read = await api.get(draftId);
      if (
        !active() ||
        gated(attempt.body.sessionId) ||
        (read.ok && heldRead(draftId, read.value.sessionId))
      )
        return "none";
      // Another answer arrived while the read was out: it is the newer evidence.
      if (unanswered.get(draftId) !== attempt || (hostSeq.get(draftId) ?? 0) !== seq)
        return "changed";
      if (retiredResponse(draftId, read)) return "changed";
      if (!read.ok)
        return read.status === 404 || read.status === 410
          ? attempt.ifMatch === 0
            ? "not_saved"
            : "changed"
          : "unreachable";
      const host = read.value;
      if (host.revision === attempt.ifMatch) return "not_saved";
      const same = (a: readonly string[], b: readonly string[]) =>
        a.length === b.length && a.every((x, i) => x === b[i]);
      const snapshots = (host.snapshots ?? []).map(
        (x) => `${x.snapshotId}:${x.state}:${x.fileIds.join(",")}`,
      );
      const sent = (attempt.body.snapshots ?? []).map(
        (x) => `${x.snapshotId}:${x.state}:${x.fileIds.join(",")}`,
      );
      const stored =
        host.revision === attempt.ifMatch + 1 &&
        host.text === attempt.body.text &&
        same(
          host.attachments.map((a) => a.attachmentId),
          attempt.body.attachmentIds,
        ) &&
        same(
          (host.files ?? []).map((f) => f.fileId),
          attempt.body.fileIds ?? [],
        ) &&
        (attempt.body.snapshots === undefined || same(snapshots, sent));
      if (!stored) return "changed";
      const d = drafts.getState().drafts[draftId];
      if (!d) return "none";
      unanswered.delete(draftId);
      saveKeys.delete(draftId);
      failures.delete(draftId);
      bumpHost(draftId);
      drafts.getState().saved(
        draftId,
        {
          revision: host.revision,
          edit: attempt.complete ? attempt.edit : -1,
          sessionId: attempt.body.sessionId,
          attachmentIds: attempt.body.attachmentIds,
          ...(attempt.body.fileIds ? { fileIds: attempt.body.fileIds } : {}),
          ...(attempt.body.snapshots ? { snapshots: attempt.body.snapshots } : {}),
          updatedAt: host.updatedAt,
        },
        attempt.uploads,
      );
      if (attempt.body.snapshots) advanceSnapshots(draftId);
      return "saved";
    },

    /** Send on a paused snapshot (a hold restored after reload): only now, and only by this tap. */
    sendPaused(draftId: string, snapshotId: string): void {
      if (!readyToSend()) return;
      const d = drafts.getState().drafts[draftId];
      const s = d && draftSnapshots(d).find((x) => x.snapshotId === snapshotId);
      if (!d || !s || s.state !== "held" || !s.paused) return;
      const send = () => {
        options.noteTurnSend?.(s.requestId);
        drafts.getState().patchSnapshot(draftId, snapshotId, {
          paused: false,
          state: "dispatched",
          dispatch: "due",
          why: undefined,
          message: s.message ?? frameFor(drafts.getState().drafts[draftId] ?? d, s),
        });
        schedule(draftId, 0);
      };
      if (!s.files.length) return send();
      void prepare(draftId, snapshotId, send, (what) => {
        if (what === "snapshot") {
          movedElsewhere(draftId, snapshotId);
          return void refresh();
        }
        const reason = "One of its files is no longer stored here. Cancel it to edit or delete it.";
        drafts
          .getState()
          .patchSnapshot(draftId, snapshotId, { why: { kind: "failed", reason } }, true);
      });
    },

    dispose(): void {
      disposed = true;
      resetCalls();
      unsubscribeDrafts();
      unfollowSends();
      unsubscribeFrames();
      unsubscribeConnection();
      unsubscribeView();
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
      unsubscribeFull();
    },
  };
}

export type DraftClient = ReturnType<typeof createDraftClient>;

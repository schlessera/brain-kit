import type { BrainUiServices } from "../root.js";
import { bindableFiles, draftFiles, type ComposerDraft } from "../stores/draft-state.js";
import { createOutgoing, draftHold, queuedHold, type SendChoices } from "./composer-send.js";
import type { PhotoCapture, PhotoCaptureState } from "./photo-capture.js";
import { sendHold, type SendHoldFacts } from "./send-hold.js";

/**
 * One root's photo sets that are not sent yet (#6585), at most one per draft.
 * The camera and the uploads are `photo-capture.ts`, which is loaded when the
 * camera is opened or a draft with photos is on screen (`draft-photos.tsx`).
 * What the composer, a reload, an account lock and a held send have to know
 * is here, because they need it when no capture screen is mounted.
 *
 * Photos that are not on the host yet live in this page only, so leaving it
 * then asks first, as for an upload that still runs.
 */

/** A Send that waits for the photos of its message. */
interface HeldSend {
  choices: SendChoices;
  /** It went out, as this request and with this text. */
  sent(message: ReturnType<typeof createOutgoing>): void;
  /** It can't go out any more, and why. */
  refused(sentence: string): void;
}

interface DraftPhotos {
  /** Stays the same while the draft's id changes. */
  readonly key: number;
  /** The draft the photos were taken for. Its content may have another id by now. */
  readonly draftId: string;
  /** Its chat, from when it has one. */
  sessionId: string | null;
  /** The earlier login these photos wait for (`DraftStoreState.parked`), null for the current one's. */
  login: string | null;
  /** Null until the code for it is loaded. */
  capture: PhotoCapture | null;
  /** The camera is wanted as soon as there is a `capture`. */
  opening: boolean;
  held: HeldSend | null;
  /** The host does not keep the set any more. */
  gone: boolean;
  /** What the composer reads. A new object only when something in it changes. */
  summary: PhotoSummary;
}

/** The photos of a message, as its composer needs them. */
export interface PhotoSummary {
  key: number;
  count: number;
  /** Photos the host has not confirmed. */
  waiting: number;
  send: PhotoCaptureState["send"];
  /** Send was pressed and waits for them. */
  held: boolean;
}

interface Registry {
  /** The current login's. */
  entries: Set<DraftPhotos>;
  /** An earlier login's: no camera, no call to the host, and in no view. */
  parked: Set<DraftPhotos>;
  /** Removed by the owner while a call was out, so not let go of yet. */
  ending: Set<DraftPhotos>;
  listeners: Set<() => void>;
  /** Sets that left their message here. The host may not have been told yet. */
  left: Set<string>;
  leaving: ((event: BeforeUnloadEvent) => void) | null;
  unwatch: (() => void) | null;
}

const registries = new WeakMap<object, Registry>();
let keys = 0;

function registry(root: BrainUiServices): Registry {
  let reg = registries.get(root.stores);
  if (!reg) {
    reg = {
      entries: new Set(),
      parked: new Set(),
      ending: new Set(),
      listeners: new Set(),
      left: new Set(),
      leaving: null,
      unwatch: null,
    };
    registries.set(root.stores, reg);
  }
  return reg;
}

/** The photo set of a draft's message, as its record has it. One the draft can't bind is a file like any other. */
export const photoSetOf = (d: Pick<ComposerDraft, "draftId" | "files"> | undefined) =>
  d && bindableFiles(d).find((f) => f.file.photoSet)?.file;

/** The photos of the message that `draftId` holds now. */
export function photosFor(root: BrainUiServices, draftId: string): DraftPhotos | undefined {
  const { resolveId } = root.stores.drafts.getState();
  for (const entry of registry(root).entries)
    if (resolveId(entry.draftId) === resolveId(draftId)) return entry;
  return undefined;
}

export function subscribePhotos(root: BrainUiServices, fn: () => void): () => void {
  const { listeners } = registry(root);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

const unstored = (entry: DraftPhotos): number[] => entry.capture?.unstored() ?? [];
/** A reload would lose photos, or a send that was promised. */
const atRisk = (reg: Registry) =>
  [...reg.entries, ...reg.parked].some((entry) => entry.held || unstored(entry).length > 0);

const chatOf = (root: BrainUiServices, { draftId, sessionId }: DraftPhotos) =>
  root.stores.drafts.getState().resolveTarget(draftId, sessionId).sessionId;

/** Its chat is deleted, or its deletion or this login's access to it is still to be answered. */
function chatHeld(root: BrainUiServices, entry: DraftPhotos): boolean {
  const chat = chatOf(root, entry);
  const { deletions } = root.stores;
  return chat !== null && (deletions.hidden(chat) || deletions.getState().validating.has(chat));
}

/** Whether a call for these photos may go out now: it carries the login of the moment. */
export const photosOnline = (root: BrainUiServices, entry: DraftPhotos): boolean => {
  const { wsStatus, awaitingFirstFrame } = root.stores.connection.getState();
  return (
    entry.login === null &&
    wsStatus === "connected" &&
    // As for any Send: a new connection's first frame says what its host can do.
    !awaitingFirstFrame &&
    !chatHeld(root, entry)
  );
};

function summarize({ key, capture, held, summary }: DraftPhotos): PhotoSummary {
  const state = capture?.state();
  const next: PhotoSummary = {
    key,
    count: state?.count ?? 0,
    waiting: capture?.unstored().length ?? 0,
    send: state?.send ?? "waiting",
    held: held !== null,
  };
  const same = (Object.keys(next) as (keyof PhotoSummary)[]).every((k) => next[k] === summary[k]);
  return same ? summary : next;
}

function changed(root: BrainUiServices, reg: Registry) {
  for (const entry of reg.entries) entry.summary = summarize(entry);
  if (typeof window !== "undefined") {
    const risk = atRisk(reg);
    if (risk && !reg.leaving) {
      reg.leaving = (event) => {
        event.preventDefault();
        event.returnValue = "";
      };
      window.addEventListener("beforeunload", reg.leaving);
    } else if (!risk && reg.leaving) {
      window.removeEventListener("beforeunload", reg.leaving);
      reg.leaving = null;
    }
  }
  if (reg.entries.size && !reg.unwatch) {
    const { drafts, connection, deletions } = root.stores;
    const again = () => settle(root, reg);
    const stops = [
      drafts.subscribe(again),
      connection.subscribe(again),
      deletions.subscribe(again),
    ];
    reg.unwatch = () => {
      for (const stop of stops) stop();
    };
  } else if (!reg.entries.size) {
    reg.unwatch?.();
    reg.unwatch = null;
  }
  for (const listener of [...reg.listeners]) listener();
}

function forget(root: BrainUiServices, reg: Registry, entry: DraftPhotos) {
  if (!reg.entries.delete(entry)) return;
  const set = entry.capture?.state().set;
  if (set) reg.left.add(set);
  entry.capture?.dispose();
  changed(root, reg);
}

/** Lets go of photos whose message has gone, and sends what waited for the last of them. */
function settle(root: BrainUiServices, reg: Registry) {
  for (const entry of [...reg.entries]) {
    const { capture } = entry;
    entry.sessionId = chatOf(root, entry);
    if (capture) {
      const { open, count, set, failures } = capture.state();
      if (open) {
        // A message that is still being made does not go out by itself.
        entry.held = null;
        continue;
      }
      const drafts = root.stores.drafts.getState();
      const d = drafts.drafts[drafts.resolveId(entry.draftId)];
      // Sent, removed or deleted, here or on another device. Which one, the host
      // tells the photos that are still on their way: a message sent without them leaves them here.
      const left = set && !draftFiles(d).some((f) => f.file.fileId === set);
      if (entry.gone || (left && !unstored(entry).length)) {
        forget(root, reg, entry);
        continue;
      }
      if (left) capture.dropped();
      // Without a photo there is nothing to keep, but for the note that one didn't work: the message's
      // view tells it, then lets go of this.
      if (count === 0 && !failures.length) {
        removePhotos(root, entry.draftId);
        continue;
      }
    }
    if (entry.held) release(root, reg, entry, entry.held);
  }
}

function release(root: BrainUiServices, reg: Registry, entry: DraftPhotos, held: HeldSend) {
  if (!photosOnline(root, entry)) return;
  const drafts = root.stores.drafts.getState();
  const { draftId, sessionId } = drafts.resolveTarget(entry.draftId, entry.sessionId);
  const hold = sendHold({
    path: "snapshot",
    tracks: { failed: false, pending: false },
    queued: queuedHold(root, draftId, sessionId),
    photos: photosHold(root, draftId, true),
    draft: draftHold(root, drafts.drafts[draftId]),
    answer: false,
  });
  if (hold.kind === "blocked") {
    entry.held = null;
    held.refused(hold.sentence);
    changed(root, reg);
  } else if (hold.kind === "send") {
    entry.held = null;
    held.sent(createOutgoing(root, draftId, sessionId, held.choices));
  }
}

function entryOf(root: BrainUiServices, draftId: string, sessionId: string | null): DraftPhotos {
  const reg = registry(root);
  let entry = photosFor(root, draftId);
  if (!entry) {
    const key = ++keys;
    entry = {
      key,
      draftId,
      sessionId,
      login: null,
      capture: null,
      opening: false,
      held: null,
      gone: false,
      summary: { key, count: 0, waiting: 0, send: "waiting", held: false },
    };
    reg.entries.add(entry);
  }
  return entry;
}

/** The draft on screen holds a photo set: its photos can be seen, continued and sent from here. */
export function showPhotos(root: BrainUiServices, draftId: string, sessionId: string | null): void {
  entryOf(root, draftId, sessionId);
  changed(root, registry(root));
}

/** Take photos for this draft's message, or go on with the ones it has. */
export function takePhotos(root: BrainUiServices, draftId: string, sessionId: string | null): void {
  const entry = entryOf(root, draftId, sessionId);
  entry.held = null;
  if (entry.capture) entry.capture.open();
  else entry.opening = true;
  changed(root, registry(root));
}

/** What the capture needs of its draft and what it does with the draft, but for the calls. */
interface PhotoDraftLink {
  removed(setId: string): boolean;
  remove(setId: string): void;
  gone(): void;
  sent(setId: string): void;
}

/** @internal The capture of this draft's photos, made once. */
export function captureOf(
  root: BrainUiServices,
  draftId: string,
  sessionId: string | null,
  make: (entry: DraftPhotos, link: PhotoDraftLink) => PhotoCapture,
): PhotoCapture {
  const reg = registry(root);
  const entry = entryOf(root, draftId, sessionId);
  if (entry.capture) return entry.capture;
  const files = () => {
    const drafts = root.stores.drafts.getState();
    const target = drafts.resolveId(entry.draftId);
    return { drafts, target, files: draftFiles(drafts.drafts[target]) };
  };
  const capture = make(entry, {
    removed: (setId) => reg.left.has(setId) && !files().files.some((f) => f.file.fileId === setId),
    remove(setId) {
      reg.left.add(setId);
      const { drafts, target, files: all } = files();
      if (all.some((f) => f.file.fileId === setId))
        drafts.edit(target, drafts.drafts[target]!.sessionId, {
          files: all.filter((f) => f.file.fileId !== setId),
        });
    },
    gone() {
      entry.gone = true;
    },
    sent(setId) {
      reg.left.add(setId);
      // Send was pressed for the message that is out already.
      entry.held = null;
      entry.gone = false;
    },
  });
  entry.capture = capture;
  capture.subscribe(() => {
    settle(root, reg);
    if (reg.entries.has(entry)) changed(root, reg);
  });
  if (entry.opening) capture.open();
  entry.opening = false;
  if (entry.held) capture.prepare();
  changed(root, reg);
  return capture;
}

/** The photos leave the message, the ones still on their way as well. */
export function removePhotos(root: BrainUiServices, draftId: string): void {
  const reg = registry(root);
  const entry = photosFor(root, draftId);
  if (!entry) return;
  reg.entries.delete(entry);
  const { capture } = entry;
  if (capture) {
    reg.ending.add(entry);
    void capture.discard().then(() => reg.ending.delete(entry));
  }
  changed(root, reg);
}

/** Send was pressed: it goes out once the photos are stored and their overview is made. */
export function holdSend(
  root: BrainUiServices,
  draftId: string,
  sessionId: string | null,
  held: HeldSend,
): void {
  const reg = registry(root);
  const entry = entryOf(root, draftId, sessionId);
  entry.held = held;
  entry.capture?.prepare();
  changed(root, reg);
  settle(root, reg);
}

/**
 * What the photos of a message mean for its Send. `waited`: Send was pressed before and waits for
 * them. A photo that could not be processed since then stops it, as nobody has seen the message
 * without that photo.
 */
export function photosHold(
  root: BrainUiServices,
  draftId: string,
  waited = false,
): SendHoldFacts["photos"] {
  const state = photosFor(root, draftId)?.capture?.state();
  if (waited && state?.failures.some((f) => f.reason === "not-processed"))
    return { blocking: "spoiledPhoto", pending: false };
  if (state?.count)
    return {
      blocking: state.send === "failed" && "unstoredPhoto",
      pending: state.send === "waiting",
    };
  const drafts = root.stores.drafts.getState();
  const set = photoSetOf(drafts.drafts[drafts.resolveId(draftId)]);
  return { blocking: false, pending: set?.photoSet?.state === "open" };
}

/** Photos that only this page has, and ones an earlier page lost, by the draft they are for. */
export function unstoredPhotos(
  root: BrainUiServices,
): { draftId: string; sessionId: string | null; numbers: number[] }[] {
  const { resolveTarget } = root.stores.drafts.getState();
  return [...registry(root).entries].flatMap((entry) => {
    const numbers = [...(entry.capture?.state().lost ?? []), ...unstored(entry)];
    return numbers.length ? [{ ...resolveTarget(entry.draftId, entry.sessionId), numbers }] : [];
  });
}

/** How many photos only this page has, whatever message and login they are for. */
export const unstoredCount = (root: BrainUiServices): number => {
  const { entries, parked } = registry(root);
  return [...entries, ...parked].reduce((sum, entry) => sum + unstored(entry).length, 0);
};

/** A reload waits while photos are taken, or are only in this page. */
export function photosBusy(root: BrainUiServices): boolean {
  const reg = registry(root);
  return atRisk(reg) || [...reg.entries].some((entry) => entry.capture?.state().open);
}

/**
 * The chat or the page was left, or the code of the camera could not be loaded: a camera that waits
 * for it does not start later by itself. Says whether one waited.
 */
export function cancelOpening(root: BrainUiServices, key: number): boolean {
  let waited = false;
  for (const entry of registry(root).entries) {
    if (entry.key !== key) continue;
    waited = entry.opening;
    entry.opening = false;
  }
  return waited;
}

/** Stops the camera at once, and one that still waits for its code. Photos already taken stay. */
export function stopPhotoCameras(root: BrainUiServices): void {
  for (const entry of registry(root).entries) {
    entry.opening = false;
    entry.capture?.stopCamera();
  }
}

/** The root is going, or its account is locked: no camera runs, and no photo stays in this page. */
export function disposePhotos(root: BrainUiServices): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  for (const entries of [reg.entries, reg.parked, reg.ending]) {
    const all = [...entries];
    entries.clear();
    for (const entry of all) entry.capture?.dispose();
  }
  changed(root, reg);
}

/** The chats with photos in this page: a new connection asks whether they are still there. */
export const photoChats = (root: BrainUiServices): string[] =>
  [...(registries.get(root.stores)?.entries ?? [])].flatMap((entry) => chatOf(root, entry) ?? []);

/** Another login: a new chat's photos (`all`: every chat's) stop and wait for theirs. */
export function parkPhotos(root: BrainUiServices, login: string, all: boolean): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  const goes = (entry: DraftPhotos) =>
    entry.login === null && (all || chatOf(root, entry) === null);
  for (const entry of [...reg.ending].filter(goes)) entry.login = login;
  for (const entry of [...reg.entries].filter(goes)) {
    entry.login = login;
    reg.entries.delete(entry);
    reg.parked.add(entry);
    entry.opening = false;
    entry.capture?.close();
  }
  changed(root, reg);
}

/** Their login or its account is back: the photos are in view and go on under their same keys. */
export function unparkPhotos(root: BrainUiServices, login: string): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  for (const entry of reg.ending) if (entry.login === login) entry.login = null;
  for (const entry of [...reg.parked].filter((parked) => parked.login === login)) {
    reg.parked.delete(entry);
    entry.login = null;
    // The same draft may be on screen already, from the host. The page with photos to store stays.
    const shown = photosFor(root, entry.draftId);
    if (shown && unstored(shown).length) {
      const numbers = unstored(entry);
      const { draftId, sessionId } = entry;
      if (numbers.length)
        root.localWork?.restore.setState((s) => ({
          photos: [...(s.photos ?? []), { draftId, sessionId, numbers }],
        }));
      entry.capture?.dispose();
      continue;
    }
    if (shown) {
      reg.entries.delete(shown);
      shown.capture?.dispose();
    }
    reg.entries.add(entry);
  }
  changed(root, reg);
  settle(root, reg);
}

/** Its chat was deleted: no photo of it stays in this page, and none is sent. */
export function retirePhotos(root: BrainUiServices, sessionId: string): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  for (const entries of [reg.entries, reg.parked, reg.ending])
    for (const entry of [...entries]) {
      if (entry.sessionId !== sessionId && chatOf(root, entry) !== sessionId) continue;
      entries.delete(entry);
      entry.capture?.dispose();
    }
  changed(root, reg);
}

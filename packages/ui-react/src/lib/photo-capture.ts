import type { AttachmentFile, PhotoSetResponse } from "@schlessera/brain-ui-sdk/protocol";
import type { PhotoFailure, PhotoSetStatus, PhotoState } from "@schlessera/brain-ui-kit";
import type { DraftCallResult } from "./draft-api.js";
import type { PhotoCamera, PhotoCameraOptions, PhotoCameraState } from "./photo-camera.js";
import type { ReducedPhoto } from "./photo-reduce.js";
import type { PhotoSetApi } from "./photo-set-api.js";

/**
 * One photo set of one draft while it can change (#6585): the camera, the
 * photos on their way to the host, and the overview made once the camera is
 * closed. It has no React and no DOM; the screens draw {@link PhotoCaptureState}.
 *
 * A photo is accepted when the camera gives it, and only then has a number.
 * From there on it is on the host, on its way, or named as failed: nothing
 * drops it but the owner. The upload needs the full-size picture until the
 * host confirms it. The preview needs its local address until the thumbnail
 * has been drawn (#6834).
 *
 * Capture mode imports this module on demand. Nothing in the initial bundle may.
 */

/** What the set needs of the draft it belongs to. */
interface PhotoDraft {
  /**
   * Runs calls that move the draft's revision while no save of the draft is
   * out, and lets none start until `run` is done. The target is the draft's
   * id and session at that moment.
   */
  alone(
    run: (target: { draftId: string; sessionId: string | null }) => Promise<void>,
  ): Promise<void>;
  /**
   * The host answered for the set. `moved`: the call was one that moves the
   * draft's revision, so the draft is at the answered one now.
   */
  answered(answer: PhotoSetResponse, moved: boolean): void;
  /** The set leaves the message. */
  remove(setId: string): void;
  /** The set left the message, and the host was not told yet: it is not this capture's. */
  removed(setId: string): boolean;
  /** The host does not keep the set for this draft any more. */
  gone(setId: string): void;
  /** Another page sent the set with its message. The photos it went without go on in the next one. */
  sent(setId: string): void;
  /** The host says this draft was sent or deleted: what is written from now on has another one. */
  deleted(draftId: string): void;
}

/** Whether the host can be reached now. */
export interface PhotoLink {
  online(): boolean;
  subscribe(changed: () => void): () => void;
}

export interface PhotoCaptureOptions {
  api: PhotoSetApi;
  camera: (options: PhotoCameraOptions) => PhotoCamera;
  reduce: (source: Blob | HTMLVideoElement) => Promise<ReducedPhoto>;
  /** A small picture for the strip, or undefined when none can be made. */
  thumb: (photo: Blob) => Promise<string | undefined>;
  /** Draws the contact sheets and finishes the set. `copies`: the photos this page took, by number. */
  finish: (
    setId: string,
    copies: ReadonlyMap<number, Blob>,
    signal: AbortSignal,
  ) => Promise<DraftCallResult<PhotoSetResponse>>;
  draft: PhotoDraft;
  link: PhotoLink;
  /** Where the host serves a stored photo. */
  photoUrl: (setId: string, number: number) => string;
  /** Most bytes of the photos of one set. */
  maxBytes: number;
  now?: () => number;
  /** The set the draft holds already. */
  set?: AttachmentFile;
  /** Numbers of photos the last page closed on. */
  lost?: readonly number[];
}

interface CapturedPhoto {
  number: number;
  src: string;
  thumb: string;
  state: PhotoState;
}

export interface PhotoCaptureState {
  /** The set's id, once the draft lists it. */
  set?: string;
  /** Changes when the next message takes over, never on a set's first upload. */
  setGeneration: number;
  /** The capture screen is open. */
  open: boolean;
  camera: PhotoCameraState;
  torch?: boolean;
  /** Photos of the set, the ones on their way and the failed ones included. */
  count: number;
  /** Their size; a photo that is still processed is not in it. */
  bytes: number;
  status: PhotoSetStatus;
  failures: readonly PhotoFailure[];
  /** In ascending order. A suspended review keeps its numbers but no image sources. */
  photos: readonly CapturedPhoto[];
  last?: { number: number; src?: string };
  full: boolean;
  catchingUp: boolean;
  roomFor?: number;
  lost: readonly number[];
  /** Photos the capture screen that just closed added. */
  added?: number;
  /**
   * Whether a message can take the set. `waiting`: it can once the photos are
   * stored and the overview is made, which `prepare` asks for. `failed`: a
   * photo is not on the host and not on its way.
   */
  send: "ready" | "waiting" | "failed";
  /** Every photo is stored, and the overview is being made. */
  preparing: boolean;
}

export interface PhotoCapture {
  state(): PhotoCaptureState;
  subscribe(changed: () => void): () => void;
  /** Show the draft's previews. The last view to leave also closes the camera. */
  mountView(): () => void;
  /** Back or Forward restored the mounted page. Leave the camera off. */
  restorePreviews(): void;
  /** Opens the capture screen and asks for the camera. */
  open(): void;
  /** Finish, X, back and Escape keep the preview in the composer. Navigation unmounts it. */
  close(reason?: "leave"): void;
  startCamera(): void;
  /** The page is left, or the account is locked: the camera stops, and only the owner starts it again. */
  stopCamera(reason?: "leave"): void;
  setTorch(on: boolean): void;
  show(video: HTMLVideoElement | null): void;
  /** One press. False when it takes no photo. */
  shutter(): boolean;
  /** Photos of the phone's own camera app join the set. */
  add(photos: readonly Blob[]): void;
  /** The review is open: no overview is made of a set that may still change. */
  review(open: boolean): void;
  remove(number: number): void;
  retry(number?: number): void;
  /** Send was pressed: finish the set as soon as it can be. */
  prepare(): void;
  /** The set leaves the message, whatever is still on its way. Resolves when this page holds nothing of it any more. */
  discard(): Promise<void>;
  /** What the draft says of the set. Another device may have changed it. */
  seen(set: AttachmentFile): void;
  /**
   * The message does not list the set any more. The host is asked for every
   * photo that is only here, the refused ones as well: it says whether the set
   * was sent or removed.
   */
  dropped(): void;
  /** Numbers of the photos that live only in this page. */
  unstored(): number[];
  dispose(): void;
}

type Step =
  | "processing"
  | "waiting"
  | "uploading"
  /** The host may have it: the same upload is sent again to find out. */
  | "checking"
  | "stored"
  | "not-uploaded"
  | "host-full"
  /** The host says the set has no room for it. Sent again once a deletion made some. */
  | "set-full"
  | "not-stored";

interface Photo {
  number: number;
  /** Names this photo to the host, so sending it twice stores it once. */
  key: string;
  step: Step;
  takenAt: number | null;
  bytes: number;
  blob: Blob | null;
  url: string | null;
  /** Kept when the photo is stored: the contact sheets are drawn from it, without a download. */
  copy?: Blob;
  thumb?: string;
  /** The same blob as the upload, needed independently until the thumbnail is drawn. */
  drawing?: Blob;
  /** Refusals that may pass, since it was last asked for. */
  refusals: number;
  /** An upload of it had no answer from the host, which may have stored it. A refusal since then settles that. */
  unsure: boolean;
  /** A deletion is out, or an upload. */
  busy: boolean;
  /** The owner deleted it; it goes once the host knows. */
  deleted: boolean;
}

/** More photos than this in processing at once would need too much memory. */
const MAX_PROCESSING = 6;
const MAX_UPLOADS = 2;
/** A busy or failing host is asked this often before the photo counts as not uploaded. */
const MAX_REFUSALS = 4;
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 30_000;
/** A notice about a photo that did not work stays at least this long. */
const NOTICE_MS = 3_000;
/** What a photo is taken to need before the first one is processed. */
const PHOTO_BYTES_GUESS = 1_500_000;

const FAILURE = {
  "not-uploaded": "not-uploaded",
  "host-full": "host-full",
  "set-full": "not-stored",
  "not-stored": "not-stored",
} as const;
const failureOf = (step: Step) =>
  step in FAILURE ? FAILURE[step as keyof typeof FAILURE] : undefined;

const passes = (status: number) =>
  status === 408 || status === 425 || status === 429 || status >= 500;
const CLOSED_FOR_GOOD = new Set(["held", "sent", "removed"]);
/** Another page sent the message. The owner removed nothing. */
const wentOut = (reason: string | undefined) => reason === "held" || reason === "sent";

export function createPhotoCapture(options: PhotoCaptureOptions): PhotoCapture {
  const { api, reduce, draft, link, photoUrl, maxBytes, now = Date.now } = options;
  const listeners = new Set<() => void>();
  const ended = new AbortController();

  let setId = options.set?.fileId ?? null;
  let setGeneration = 0;
  /** The draft lists the set: storing another photo leaves its revision as it is. */
  let bound = setId !== null;
  let finished = options.set?.photoSet?.state === "finished";
  const known = options.set?.photoSet;
  let lost: readonly number[] = options.lost ?? [];
  // A lost photo keeps its number: the message may speak of it.
  let next = Math.max(known?.lastNumber ?? 0, ...lost) + 1;
  let photos: Photo[] = [];
  /** What the host said the set holds, until its photos are listed. */
  let unlisted: { count: number; bytes: number } | null = null;
  /** Photos that could not be processed, and when that was said. They never joined the set. */
  let spoiled: { number: number; at: number }[] = [];
  /** A press or a close clears what has been on screen long enough to be read. */
  const clearSpoiled = () => {
    spoiled = spoiled.filter((f) => now() - f.at < NOTICE_MS);
  };
  /** What the draft was last told of the set. */
  let newest = { lastNumber: known?.lastNumber ?? 0, held: known?.count ?? 0 };
  /** Room on the host as it last said, and the bytes on their way then are not in it. */
  let space: number | null = null;

  let screen = false;
  let views = 0;
  let previews = true;
  let reviewing = false;
  let added: number | undefined;
  let openedAt = next;
  /** Presses without a photo yet, the one the camera works on included. */
  let presses = 0;
  let taking = false;
  /** The owner is done with the set: finish it. Not so for a set found in the draft. */
  let wanted = false;
  let finishing: AbortController | null = null;
  /** A call that moves the draft's revision is out. */
  let moving = false;
  /** The first upload can need the same photo again even after the set is discarded. */
  let binding: Photo | undefined;
  let deleting = false;
  /** The set whose photos are being read from the host. */
  let listing: string | null = null;
  /** Goes up with each change of the set this page hears of: a list asked for before is asked for again. */
  let heard = 0;
  /** The host told of a change: once no call is out, the page compares how many photos there are. */
  let recount = false;
  /** Another device added a photo, or may have: the host is past a number that was not a photo of this page. */
  let others = false;
  /** The lowest number this page or the last one gave up without the host having it. */
  let givenUp = Math.min(...lost);
  /** Another device used the numbers up to this one, and photos that are only here have some of them. */
  let taken = 0;
  /** The set's deleted numbers as the host last listed them. */
  let deletedThere: readonly number[] = [];
  let strays = 0;
  /** The set went out with its message, and photos that are only here did not. */
  let wentWithout = false;
  /** The set whose photos were asked for again, as the message did not list it any more. */
  let askedOf: string | null = null;
  let discarded = false;
  let pause: ReturnType<typeof setTimeout> | undefined;
  let pauseMs = FIRST_PAUSE_MS;
  const paused = new Set<() => void>();

  const stored = (number: number, bytes = 0): Photo => ({
    number,
    key: "",
    step: "stored",
    takenAt: null,
    bytes,
    blob: null,
    url: null,
    refusals: 0,
    unsure: false,
    busy: false,
    deleted: false,
  });
  if (known) {
    // Without a gap the numbers are known before the host lists them.
    if (known.count === known.lastNumber)
      photos = Array.from({ length: known.count }, (_, i) =>
        stored(i + 1, known.bytes / known.count),
      );
    else unlisted = { count: known.count, bytes: known.bytes };
  }

  const camera = options.camera({
    changed: () => {
      take();
      changed();
    },
    stopping: (video) => {
      // A press is never lost: what the camera still owes is the picture it showed last.
      const owed = presses;
      presses = 0;
      if (video) for (let i = 0; i < owed; i++) accept(video, now());
    },
  });

  // ---- What the screens read ----

  let current: PhotoCaptureState;
  const present = () => photos.filter((p) => !p.deleted);
  const count = () => present().length + (unlisted?.count ?? 0);

  function room() {
    const all = present();
    const sizes = all.filter((p) => p.bytes > 0).map((p) => p.bytes);
    const one = sizes.length ? Math.max(...sizes) * 1.25 : PHOTO_BYTES_GUESS;
    const used = sizes.reduce((sum, bytes) => sum + bytes, unlisted?.bytes ?? 0);
    const coming = presses + all.filter((p) => p.step === "processing").length;
    const left = maxBytes - used - coming * one;
    const waiting = all.reduce((sum, p) => sum + (p.step === "stored" ? 0 : p.bytes), 0);
    const onHost = space === null ? left : space - waiting - coming * one;
    return {
      full: left < one || all.some((p) => p.step === "set-full"),
      photos: sizes.length
        ? Math.max(
            0,
            Math.floor(
              (Math.min(left, onHost) * sizes.length) / sizes.reduce((sum, bytes) => sum + bytes),
            ),
          )
        : undefined,
    };
  }
  const hostFull = () => present().some((p) => p.step === "host-full");
  const processing = () => photos.filter((p) => p.step === "processing").length;

  function statusOf(all: Photo[]): PhotoSetStatus {
    const failures = all.flatMap((p) => failureOf(p.step) ?? []);
    const refused = failures.filter((f) => f !== "not-uploaded").length;
    if (refused) return { state: "not-stored", photos: refused };
    if (failures.length) return { state: "not-uploaded", photos: failures.length };
    const coming = all.filter((p) => p.step !== "stored");
    const checking = coming.filter((p) => p.step === "checking").length;
    if (!coming.length) return { state: "stored" };
    if (!link.online()) return { state: "offline", photos: coming.length };
    if (coming.length > checking) return { state: "uploading", photos: coming.length - checking };
    return { state: "checking", photos: checking };
  }

  function read(): PhotoCaptureState {
    const all = present();
    const status = statusOf(all);
    const { full, photos: roomFor } = room();
    const latest = all.at(-1);
    // Keep an open review mounted across Back so the strip remembers its
    // visible range and the stage its zoom. Hide all image sources together:
    // omitting only revoked photos would select and download a neighbour.
    const src = (p: Photo) => p.url ?? photoUrl(setId!, p.number);
    const thumbnail = (p: Photo) =>
      previews && p.step !== "processing" ? (p.thumb ?? src(p)) : undefined;
    const settled = status.state === "stored" && !moving && !photos.some((p) => p.deleted);
    const failed = status.state === "not-uploaded" || status.state === "not-stored";
    return {
      set: bound ? setId! : undefined,
      setGeneration,
      open: screen,
      camera: camera.state,
      torch: camera.torch,
      count: count(),
      bytes: Math.round(all.reduce((sum, p) => sum + p.bytes, unlisted?.bytes ?? 0)),
      status,
      failures: [
        ...all.flatMap((p) => {
          const reason = failureOf(p.step);
          return reason ? [{ number: p.number, reason }] : [];
        }),
        ...spoiled.map(({ number }) => ({ number, reason: "not-processed" as const })),
      ].sort((a, b) => a.number - b.number),
      photos: (previews || reviewing ? all : [])
        .filter((p) => p.step !== "processing")
        .map((p) => {
          const failure = failureOf(p.step);
          const waiting = p.step === "waiting" || p.step === "uploading" || p.step === "checking";
          return {
            number: p.number,
            src: previews ? src(p) : "",
            thumb: thumbnail(p) ?? "",
            state:
              failure ??
              (p.step === "stored"
                ? "stored"
                : waiting && !link.online()
                  ? "offline"
                  : p.step === "checking"
                    ? "checking"
                    : "uploading"),
          };
        }),
      last: latest && {
        number: latest.number,
        src: thumbnail(latest),
      },
      full,
      catchingUp: processing() >= MAX_PROCESSING,
      roomFor,
      lost,
      added,
      send: failed ? "failed" : settled && finished && !screen && !reviewing ? "ready" : "waiting",
      preparing: settled && !finished && wanted && !screen && !reviewing && count() > 0,
    };
  }

  function changed() {
    if (ended.signal.aborted) return;
    current = read();
    for (const listener of [...listeners]) listener();
  }

  // ---- Taking photos ----

  /** A photo exists from here on, with a number no other photo of the set gets. */
  function accept(source: Blob | HTMLVideoElement, takenAt: number | null) {
    const photo: Photo = {
      ...stored(next++),
      key: crypto.randomUUID(),
      step: "processing",
      takenAt,
    };
    photos.push(photo);
    void shrink(photo, source);
  }

  async function shrink(photo: Photo, source: Blob | HTMLVideoElement) {
    let reduced: ReducedPhoto | null = null;
    try {
      reduced = await reduce(source);
    } catch {
      /* Named below. */
    }
    if (ended.signal.aborted || discarded) return;
    if (!reduced || photo.deleted) {
      drop(photo);
      if (!photo.deleted) spoiled.push({ number: photo.number, at: now() });
    } else {
      const { blob } = reduced;
      photo.takenAt ??= reduced.capturedAt;
      photo.bytes = reduced.bytes;
      photo.blob = blob;
      photo.copy = reduced.copy;
      if (previews) photo.url = URL.createObjectURL(blob);
      photo.step = "waiting";
      void drawThumbnail(photo, blob);
    }
    take();
    work();
    changed();
  }

  async function drawThumbnail(photo: Photo, blob: Blob) {
    photo.drawing = blob;
    let thumb: string | undefined;
    try {
      thumb = await options.thumb(blob);
    } catch {
      // The stored photo can stand in for a thumbnail that could not be made.
    }
    photo.drawing = undefined;
    if (ended.signal.aborted || discarded || photo.deleted || !photos.includes(photo)) return;
    photo.thumb = thumb;
    if (photo.step === "stored") revoke(photo);
    changed();
  }

  /** Lets the camera take the photos it owes, one after another. */
  async function take() {
    if (taking || !presses || camera.state !== "ready" || processing() >= MAX_PROCESSING) return;
    taking = true;
    const source = await camera.take().catch(() => null);
    taking = false;
    // Without a picture the camera has stopped, and its last picture served the press.
    // Presses since then are for the camera that runs now.
    if (source && presses && camera.state === "ready") {
      presses--;
      accept(source, now());
      changed();
    }
    void take();
  }

  // ---- The host ----

  /** The host was not reached, or is busy: everything waits a little longer each time. */
  function wait() {
    if (pause !== undefined) return;
    pause = setTimeout(resume, pauseMs);
    pauseMs = Math.min(pauseMs * 2, LONGEST_PAUSE_MS);
  }
  function resume() {
    clearTimeout(pause);
    pause = undefined;
    const waiting = [...paused];
    paused.clear();
    for (const go of waiting) go();
    work();
  }
  const reachable = () => pause === undefined && link.online();
  /** Resolves when the host may be asked again. */
  const reached = () =>
    new Promise<void>((resolve) => {
      if (reachable() || ended.signal.aborted) resolve();
      else paused.add(() => void reached().then(resolve));
    });

  /** The host told of a change. */
  function news() {
    heard++;
    recount = true;
  }

  function answered(answer: PhotoSetResponse, of: "photo" | "set", moved = false) {
    news();
    pauseMs = FIRST_PAUSE_MS;
    if (answer.space) space = answer.space.bytes;
    if (answer.draft) bound = true;
    const { state, count: held, lastNumber } = answer.file.photoSet!;
    if (lastNumber >= Math.min(next, givenUp)) {
      others = true;
      givenUp = Infinity;
    }
    next = Math.max(next, lastNumber + 1);
    // Two photos go out at once, and the older answer may come last. It is not older if another
    // device deleted photos: `recount` finds out.
    const older = lastNumber < newest.lastNumber || held < newest.held;
    if (of === "photo" && older && !moved) return;
    newest = { lastNumber, held };
    finished = state === "finished";
    draft.answered(answer, moved);
    // The answer advances the draft and can put its removed set back. Detach it
    // before yielding, or the composer will start a new preview from the host.
    if (discarded && moved && setId && bound) {
      draft.remove(setId);
      bound = false;
    }
  }

  const revoke = (photo: Photo) => {
    if (photo.url) URL.revokeObjectURL(photo.url);
    photo.url = null;
  };
  // Only a mounted view needs URLs. Uploads and drawing can both outlive it.
  const leavePreviews = () => {
    previews = false;
    for (const photo of photos) revoke(photo);
  };
  const showPreviews = () => {
    if (previews || discarded || ended.signal.aborted) return;
    previews = true;
    for (const photo of present()) {
      const source = photo.blob ?? photo.drawing;
      if (source) photo.url = URL.createObjectURL(source);
    }
    changed();
  };
  const discardPreview = (photo: Photo) => {
    revoke(photo);
    photo.drawing = undefined;
    photo.thumb = undefined;
  };
  const release = (photo: Photo, keepUpload = false) => {
    discardPreview(photo);
    if (!keepUpload) photo.blob = null;
    photo.copy = undefined;
  };
  function releasePhotos(retry?: Photo) {
    for (const photo of photos) release(photo, photo === retry);
    photos = [];
    unlisted = null;
    // The last snapshot owns the thumbnail strings too. A stopped camera may never publish again.
    current = read();
  }
  const drop = (photo: Photo) => {
    if (photo.step !== "stored") {
      givenUp = Math.min(givenUp, photo.number);
      // A list shows it in place of another device's photo with that number.
      recount = true;
    }
    release(photo);
    photos = photos.filter((p) => p !== photo);
  };

  /** Photos the host never had move on to numbers no other device used, in their order. */
  function renumber(lastNumber: number) {
    const unsent = photos.filter((p) => !p.busy && p.step !== "stored" && !p.unsure);
    next = Math.max(lastNumber, ...photos.filter((p) => !unsent.includes(p)).map((p) => p.number));
    for (const photo of unsent) {
      photo.number = ++next;
      photo.key = crypto.randomUUID();
    }
    next++;
    photos.sort((a, b) => a.number - b.number);
  }

  /**
   * Sends one photo and records the answer. `unknown`: the host may have it.
   * `gone`: it does not keep this set for the draft. `sent`: the set went out
   * with its message, without this photo.
   */
  async function send(
    photo: Photo,
    first = false,
  ): Promise<"settled" | "unknown" | "gone" | "sent"> {
    const { number, key, blob, takenAt: capturedAt } = photo;
    photo.busy = true;
    photo.step = "uploading";
    changed();
    const answer = await api.put(setId!, number, { key, blob: blob!, capturedAt }, ended.signal);
    photo.busy = false;
    if (ended.signal.aborted) return "settled";
    if (answer.ok) {
      photo.step = "stored";
      photo.refusals = 0;
      // Stored, and deleted by another device before this answer came.
      if (deletedThere.includes(number)) drop(photo);
      else {
        photo.blob = null;
        if (!photo.drawing) revoke(photo);
      }
      answered(answer.value, "photo", first);
      return "settled";
    }
    const { status, body } = answer;
    photo.step = "waiting";
    // A proxy that gave up says nothing about the host.
    const unknown = status === 0 || (status >= 500 && status !== 503 && status !== 507);
    // The host looks for the photo before it refuses one, but not when it is busy.
    photo.unsure = unknown || (photo.unsure && passes(status) && status !== 507);
    if (status === 0) {
      photo.step = "checking";
      wait();
      return "unknown";
    }
    // Deleted meanwhile, and the host does not have it: nothing is owed.
    if (photo.deleted && !photo.unsure) {
      drop(photo);
      return "settled";
    }
    if (body.error === "PHOTO_NUMBER_TAKEN" && body.lastNumber !== undefined) {
      taken = Math.max(taken, body.lastNumber);
      return "settled";
    }
    if (body.error === "PHOTO_DELETED") {
      news();
      drop(photo);
      return "settled";
    }
    if (body.error === "PHOTO_SET_CLOSED" && body.reason === "finished") {
      // Another page bound the set. Reopen it for a live capture, but a discarded
      // first upload did not bind it and must not remove it from the draft.
      if (!discarded) finished = bound = true;
      return "settled";
    }
    if (body.error === "PHOTO_SET_FULL") photo.step = "set-full";
    else if (status === 507) photo.step = "host-full";
    else if (passes(status)) {
      // The draft's revision, or a deletion, hangs on whether the host has it: ask until it says so.
      const owed = photo.unsure && (first || photo.deleted);
      if (owed) photo.step = "checking";
      else if (++photo.refusals >= MAX_REFUSALS) {
        photo.step = "not-uploaded";
        return "settled";
      }
      wait();
      if (owed) return "unknown";
    } else {
      if (wentOut(body.reason)) return "sent";
      photo.step = "not-stored";
      if (status === 404 || status === 410 || CLOSED_FOR_GOOD.has(body.reason ?? "")) return "gone";
    }
    return "settled";
  }

  /** While numbers are taken, only a photo the host may have goes out: the others get new numbers after it. */
  const toSend = () =>
    photos.find(
      (p) =>
        !p.busy &&
        p.blob &&
        (p.step === "waiting" || p.step === "checking") &&
        (!taken || p.unsure),
    );
  const toDelete = () => photos.find((p) => !p.busy && p.deleted && p.step === "stored");

  /** The first photo binds the set to the draft, and reopening moves the draft on as well. */
  async function move() {
    moving = true;
    await draft.alone(async (target) => {
      let unknown = false;
      while (!ended.signal.aborted && (unknown || !discarded)) {
        if (setId && bound) {
          const opened = await api.reopen(setId);
          if (ended.signal.aborted) return;
          if (opened.ok) return answered(opened.value, "set", true);
          if (opened.status !== 0 && !passes(opened.status)) return lose(opened.body.reason);
          wait();
          unknown = true;
        } else {
          if (!setId && !(await create(target))) return;
          binding ??= toSend();
          if (!binding) return;
          const sent = await send(binding, true);
          if (sent === "settled") return;
          if (sent !== "unknown") {
            setId = null;
            return stray();
          }
          unknown = true;
        }
        // The draft may have moved on already: no save of it goes out before that is known.
        changed();
        await reached();
      }
    });
    binding = undefined;
    moving = false;
    if (discarded) leave();
    work();
    changed();
  }

  async function create(target: { draftId: string; sessionId: string | null }): Promise<boolean> {
    const made = await api.create(target.draftId, target.sessionId);
    // Creation doesn't move the draft. A set found after removal can belong to another page.
    if (ended.signal.aborted || discarded) return false;
    if (made.ok) {
      // The host was not told yet that this set left the message.
      if (draft.removed(made.value.file.fileId)) {
        wait();
        return false;
      }
      setId = made.value.file.fileId;
      deletedThere = [];
      if (!made.value.draft) return true;
      // The draft has this set already, from another device or tab: its photos stay, and these join them.
      const { lastNumber } = made.value.file.photoSet!;
      if (photos.some((p) => p.number <= lastNumber)) renumber(lastNumber);
      answered(made.value, "set");
      relist();
      return false;
    }
    const { status } = made;
    if (status === 507) refuse("host-full");
    else if (status === 410) {
      draft.deleted(target.draftId);
      stray();
    } else if (status === 0 || passes(status)) wait();
    else refuse("not-stored");
    return false;
  }
  const refuse = (step: Step) => {
    for (const photo of photos) if (photo.blob && !photo.busy) photo.step = step;
  };

  /** The draft was sent or deleted before it had a photo: its successor takes the set. */
  function stray() {
    if (++strays >= MAX_REFUSALS) return refuse("not-stored");
    for (const photo of photos) if (photo.step === "not-stored") photo.step = "waiting";
    wait();
  }

  /** The host does not keep the set for this draft any more. */
  function lose(reason?: string) {
    if (!setId) return;
    if (wentOut(reason) && present().some((p) => p.step !== "stored")) {
      wentWithout = true;
      return;
    }
    refuse("not-stored");
    // The host deletes nothing of it any more either.
    for (const photo of [...photos]) if (photo.deleted && !photo.busy) drop(photo);
    wanted = false;
    draft.gone(setId);
  }

  /**
   * The message went out from another page without the photos that are only
   * here. They become a set of their own, in the message that is written next.
   */
  function moveOn() {
    draft.sent(setId!);
    setGeneration++;
    wentWithout = false;
    strays = 0;
    setId = null;
    bound = finished = false;
    unlisted = null;
    lost = [];
    newest = { lastNumber: 0, held: 0 };
    openedAt = 1;
    for (const photo of [...photos]) if (photo.deleted || photo.step === "stored") drop(photo);
    recount = others = false;
    givenUp = Infinity;
    taken = 0;
    for (const photo of photos) {
      if (photo.blob) photo.step = "waiting";
      photo.refusals = 0;
      photo.unsure = false;
    }
    renumber(0);
  }

  async function upload(photo: Photo) {
    const sent = await send(photo);
    if (sent === "gone" || sent === "sent") lose(sent);
    work();
    changed();
  }

  async function removeStored(photo: Photo) {
    photo.busy = true;
    deleting = true;
    const answer = await api.remove(setId!, photo.number);
    photo.busy = false;
    deleting = false;
    if (ended.signal.aborted) return;
    const { error, reason } = answer.ok ? { error: "", reason: "" } : answer.body;
    if (answer.ok || error === "PHOTO_NOT_FOUND") {
      drop(photo);
      if (answer.ok) answered(answer.value, "set");
      else news();
      makeRoom();
    } else if (error === "PHOTO_SET_CLOSED" && reason === "finished") finished = true;
    else if (answer.status === 0 || passes(answer.status)) wait();
    else {
      drop(photo);
      lose(reason);
    }
    work();
    changed();
  }

  /** A deletion made room: what the full set refused goes out again. */
  function makeRoom() {
    for (const photo of photos) if (photo.step === "set-full") photo.step = "waiting";
  }

  async function finish() {
    const attempt = new AbortController();
    finishing = attempt;
    const copies = new Map(photos.flatMap(({ number, copy }) => (copy ? [[number, copy]] : [])));
    const signal = AbortSignal.any([attempt.signal, ended.signal]);
    const answer = await options.finish(setId!, copies, signal);
    if (finishing === attempt) finishing = null;
    if (ended.signal.aborted || discarded) return;
    if (answer.ok) answered(answer.value, "set");
    else if (attempt.signal.aborted) {
      // It went on without us or not: the next change of the set finds out.
    } else if (answer.body.error === "PHOTO_NOT_FOUND") {
      // Another device deleted a photo since they were listed. The next attempt lists them again.
      wait();
    } else if (answer.status === 404 || CLOSED_FOR_GOOD.has(answer.body.reason ?? ""))
      lose(answer.body.reason);
    else wait();
    work();
    changed();
  }

  /** Starts whatever can start now. Every end of a call comes back here. */
  function work() {
    if (ended.signal.aborted || discarded || moving || !reachable()) return;
    // A photo that is being deleted may have left the list already.
    const quiet = !deleting && !photos.some((p) => p.busy);
    if (wentWithout) {
      // A photo that is still out may have been in time for the message.
      if (!quiet) return;
      moveOn();
    }
    if (quiet) {
      if (taken && !toSend()) {
        renumber(taken);
        taken = 0;
        // The photos that have the numbers are not shown here yet.
        relist();
      }
      if (recount) {
        const here = photos.filter((p) => p.step === "stored").length;
        const differs = others || here !== newest.held;
        recount = others = false;
        // Another device changed the set too, or the last answer was not the newest.
        if (differs) relist();
      }
    }
    const deletion = toDelete();
    if (finished ? deletion || toSend() : !bound && toSend()) {
      if (quiet) void move();
      return;
    }
    if (deletion && !deleting) void removeStored(deletion);
    while (photos.filter((p) => p.busy && p.step === "uploading").length < MAX_UPLOADS) {
      const photo = toSend();
      if (!photo) break;
      void upload(photo);
    }
    if (
      wanted &&
      !screen &&
      !reviewing &&
      !finished &&
      !finishing &&
      setId &&
      count() > 0 &&
      photos.every((p) => p.step === "stored" && !p.deleted)
    )
      void finish();
  }

  /** The set changed elsewhere. */
  function relist() {
    heard++;
    // One that is out for the photos' last set does not count: its answer is not used.
    if (setId && listing !== setId) void list();
  }

  async function list() {
    const of = setId!;
    listing = of;
    // The photos may have a new set by the time the host can be asked, or has answered.
    // Removal can still be waiting for a first upload or reopen. A list cannot settle either.
    const over = () => ended.signal.aborted || discarded || setId !== of;
    for (;;) {
      await reached();
      if (over()) return;
      const since = heard;
      const answer = await api.list(of);
      if (over()) return;
      if (answer.ok && since !== heard) continue;
      if (answer.ok) {
        const { photos: onHost, deleted } = answer.value;
        deletedThere = deleted;
        const before = new Map(photos.map((p) => [p.number, p]));
        const named = new Set(onHost.map((p) => p.number));
        for (const number of deleted) {
          const here = before.get(number);
          if (here?.step === "stored") release(here);
        }
        photos = [
          ...onHost.map(({ number, bytes }) => {
            const here = before.get(number);
            // What is still on its way may not be the photo the host has with that number.
            return here && here.step !== "stored"
              ? here
              : Object.assign(here ?? stored(number), { bytes });
          }),
          // Taken on this page since: the list may be older than they are. One still on its way
          // stays whatever the list says of its number: only its own answer tells whose that was.
          ...photos.filter(
            (p) =>
              !named.has(p.number) &&
              p.key !== "" &&
              (p.step !== "stored" || !deleted.includes(p.number)),
          ),
        ].sort((a, b) => a.number - b.number);
        unlisted = null;
        listing = null;
        lost = lost.filter((n) => !named.has(n) && !deleted.includes(n));
        answered(answer.value, "set");
        // The list is what the host has. Asking again would not make a failed photo a stored one.
        recount = others = false;
        work();
        return changed();
      }
      if (answer.status !== 0 && !passes(answer.status)) {
        listing = null;
        lose();
        return changed();
      }
      wait();
    }
  }

  /** The set leaves the message once no call can bring it back. */
  function leave() {
    if (setId && bound) draft.remove(setId);
    dispose();
  }

  function dispose() {
    if (ended.signal.aborted) return;
    presses = 0;
    ended.abort();
    camera.stop();
    clearTimeout(pause);
    for (const go of [...paused]) go();
    binding = undefined;
    releasePhotos();
    unlink();
    listeners.clear();
  }

  const unlink = link.subscribe(() => {
    if (link.online()) {
      pauseMs = FIRST_PAUSE_MS;
      resume();
    }
    changed();
  });
  current = read();
  if (setId) void list();

  const capture: PhotoCapture = {
    state: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    mountView() {
      // Replacing a mounted view does not bring a cached page back.
      if (++views === 1) showPreviews();
      return () => {
        if (--views === 0) capture.close("leave");
      };
    },
    restorePreviews() {
      if (views) showPreviews();
    },
    open() {
      showPreviews();
      finishing?.abort();
      screen = true;
      wanted = true;
      lost = [];
      spoiled = [];
      added = undefined;
      openedAt = next;
      camera.start();
      changed();
    },
    close(reason) {
      // The review ends with the screen it was opened from.
      reviewing = false;
      if (screen) {
        screen = false;
        camera.stop();
        clearSpoiled();
        // A set joined while the camera was open can also list photos taken elsewhere.
        added = present().filter((p) => p.key !== "" && p.number >= openedAt).length || undefined;
      }
      if (reason === "leave") leavePreviews();
      work();
      changed();
    },
    startCamera: () => camera.start(),
    stopCamera(reason) {
      camera.stop("stopped");
      if (reason === "leave") {
        leavePreviews();
        changed();
      }
    },
    setTorch: (on) => camera.setTorch(on),
    show: (video) => camera.show(video),
    shutter() {
      if (!screen || camera.state !== "ready" || room().full || hostFull()) return false;
      // The phone is catching up: one press waits with it, not a series.
      if (processing() >= MAX_PROCESSING && presses > 0) return false;
      clearSpoiled();
      presses++;
      void take();
      changed();
      return true;
    },
    add(files) {
      clearSpoiled();
      for (const file of files) accept(file, null);
      changed();
    },
    review(open) {
      reviewing = open;
      if (open) {
        finishing?.abort();
        lost = [];
        spoiled = [];
      }
      work();
      changed();
    },
    remove(number) {
      const photo = photos.find((p) => p.number === number && !p.deleted);
      if (!photo) return;
      photo.deleted = true;
      discardPreview(photo);
      wanted = true;
      const sent = photo.busy || photo.step === "stored" || photo.step === "checking";
      if (!sent && photo.step !== "processing") {
        // After a failure the host may have it all the same: ask, then delete it there.
        if (photo.unsure) photo.step = "checking";
        else drop(photo);
        makeRoom();
      }
      work();
      changed();
    },
    retry(number) {
      for (const photo of present()) {
        if (number !== undefined && photo.number !== number) continue;
        if (photo.step !== "not-uploaded" && photo.step !== "host-full") continue;
        photo.step = "waiting";
        photo.refusals = 0;
      }
      resume();
      changed();
    },
    prepare() {
      wanted = true;
      lost = [];
      spoiled = [];
      work();
      changed();
    },
    discard() {
      discarded = true;
      // No more previews or sheets. Only the upload that can move the draft may be retried.
      releasePhotos(binding);
      finishing?.abort();
      camera.stop();
      if (!moving) leave();
      else if (setId && bound) draft.remove(setId);
      return new Promise((resolve) => {
        if (ended.signal.aborted) resolve();
        else ended.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    seen({ photoSet }) {
      if (!photoSet) return;
      const { count: held, lastNumber, state } = photoSet;
      const same = held === newest.held && lastNumber === newest.lastNumber;
      if (!same || finished !== (state === "finished")) relist();
    },
    dropped() {
      if (askedOf === setId) return;
      askedOf = setId;
      for (const photo of present()) {
        if (!photo.blob || !failureOf(photo.step)) continue;
        photo.step = "waiting";
        photo.refusals = 0;
      }
      resume();
      changed();
    },
    unstored: () => [
      ...present()
        .filter((p) => p.step !== "stored")
        .map((p) => p.number),
      // A press has flashed and buzzed: it counts before the camera gave its photo.
      ...Array.from({ length: presses }, (_, i) => next + i),
    ],
    dispose,
  };
  return capture;
}

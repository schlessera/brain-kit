/**
 * The page side of `../photo-capture-runtime.test.ts`: the public ChatPage
 * behind the public ConnectionGate, and counters of what the page holds, set
 * up before the app runs. The camera, the pictures, the uploads and the host
 * are the real ones.
 */
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type { PhotoSetResponse } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider, ChatPage, ConnectionGate, createBrainUiRoot } from "../../src/index.ts";
import { photoSetOf, photosFor } from "../../src/lib/draft-photos.ts";

const cameras: MediaStreamTrack[] = [];
const urls = new Set<string>();
const revocations = new Map<string, number>();
/** Every full-size picture this page got, from the camera or from the processing, while it can still be read. */
const pictures: WeakRef<Blob>[] = [];
let mostUrls = 0;
/** The small copy of every photo this page processed, while something still holds it. */
const copies: WeakRef<Blob>[] = [];
globalThis.Worker = class extends Worker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    this.addEventListener("message", ({ data }) => {
      if (data?.copy) copies.push(new WeakRef(data.copy));
    });
  }
};

const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
/** What the camera was asked for, each time. */
const asked: MediaStreamConstraints[] = [];
/** The name of the error the browser answers with instead of a camera. */
let refusal = "";
/** What happens the moment the camera is asked for next. */
let atAsk = () => {};
navigator.mediaDevices.getUserMedia = async (constraints) => {
  asked.push(structuredClone(constraints ?? {}));
  atAsk();
  atAsk = () => {};
  if (refusal) throw new DOMException("The test has no camera to give.", refusal);
  const stream = await open(constraints);
  cameras.push(...stream.getTracks());
  return stream;
};
const seen = (picture: Blob) => {
  pictures.push(new WeakRef(picture));
  return picture;
};
const createUrl = URL.createObjectURL.bind(URL);
const revokeUrl = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (source) => {
  const url = createUrl(source);
  if (source instanceof Blob && source.type.startsWith("image/")) {
    seen(source);
    urls.add(url);
  }
  mostUrls = Math.max(mostUrls, urls.size);
  return url;
};
URL.revokeObjectURL = (url) => {
  if (urls.delete(url) || revocations.has(url))
    revocations.set(url, (revocations.get(url) ?? 0) + 1);
  revokeUrl(url);
};
const takePhoto = ImageCapture.prototype.takePhoto;
let exposures = 0;
let fixedPicture: Blob | undefined;
let releaseRead: (() => void) | undefined;
/** The camera takes a still and has no picture yet. */
let slow = false;
/** The next pictures are none, which shows once `go` is called. */
let spoiled: { wait: Promise<void>; go: () => void } | null = null;
ImageCapture.prototype.takePhoto = async function (...how) {
  if (slow) return new Promise<Blob>(() => {});
  if (spoiled) {
    const { wait } = spoiled;
    const noPicture = new Blob(["no picture"], { type: "image/jpeg" });
    // The processing reads the start of the file first.
    noPicture.slice = () =>
      Object.assign(new Blob(), { arrayBuffer: () => wait.then(() => new ArrayBuffer(0)) });
    return noPicture;
  }
  const number = ++exposures;
  const still = await takePhoto.apply(this, how);
  if (!fixedPicture) return seen(still);
  // Keep the real camera and substitute only the pixels. Hold the third
  // photo's first read so its number is visible before its size is known.
  const picture = new Blob([fixedPicture], { type: fixedPicture.type });
  if (number === 3) {
    const held = new Promise<void>((resolve) => (releaseRead = resolve));
    const slice = picture.slice.bind(picture);
    picture.slice = (...args) => {
      const head = slice(...args);
      const read = head.arrayBuffer.bind(head);
      head.arrayBuffer = () => held.then(read);
      return head;
    };
  }
  return seen(picture);
};
// What the camera did when the page went: read by the next page.
addEventListener("pagehide", () => {
  sessionStorage.setItem("cameras-at-exit", JSON.stringify(cameras.map((t) => t.readyState)));
});

const root = createBrainUiRoot({
  storagePrefix: "odysseus-photos",
  config: { appName: "Odysseus’s notebook", assistantName: "Brain" },
});
let setMounted: (mounted: boolean) => void = () => {};
let remountChat: () => void = () => {};
function Page() {
  const [mounted, set] = useState(true);
  const [key, setKey] = useState(0);
  setMounted = set;
  remountChat = () => setKey((n) => n + 1);
  return mounted ? createElement(ChatPage, { key }) : createElement("p", null, "Actions");
}
const chat = createElement(ConnectionGate, { children: createElement(Page) });
createRoot(document.getElementById("app")!).render(
  createElement(BrainUiProvider, { root, children: chat }),
);

const draftPhotos = () =>
  photosFor(root, root.stores.drafts.getState().idFor(root.stores.chat.getState().activeSessionId));
const photosOnScreen = () => draftPhotos()?.summary;

/** Needs `--expose-gc`. */
async function collectGarbage() {
  for (let i = 0; i < 3; i++) {
    (globalThis as unknown as { gc(): void }).gc();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

// Keep only labels across navigation. Retaining image nodes here could keep
// their decoded pictures alive and change what Back has to fetch.
let reviewHistory: () => { removed: string[]; mounted: string[]; changes: string[] };
const photosPage = {
  watchReview() {
    const stage = document.querySelector(".bk-photo-stage")!;
    const strip = document.querySelector(".bk-photo-strip")!;
    const removed: string[] = [];
    const mounted: string[] = [];
    const changes: string[] = [];
    const record = (nodes: NodeList, labels: string[]) => {
      for (const node of nodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches("[role=radio]")) changes.push(node.getAttribute("aria-label")!);
        if (node.matches(".bk-photo-slot")) labels.push(node.querySelector("img")!.alt);
      }
    };
    const observer = new MutationObserver((records) => {
      for (const mutation of records) {
        // Even a selection which changes back in the same task leaves records.
        if (mutation.attributeName) {
          const el = mutation.target as Element;
          // React can write the same src again on mount.
          if (mutation.oldValue !== el.getAttribute(mutation.attributeName))
            changes.push(`${el.getAttribute("aria-label") ?? el.className} ${mutation.attributeName}`);
        }
        record(mutation.removedNodes, removed);
        record(mutation.addedNodes, mounted);
      }
    });
    observer.observe(stage, {
      subtree: true,
      childList: true,
      attributeOldValue: true,
      attributeFilter: ["inert", "src"],
    });
    observer.observe(strip, {
      subtree: true,
      childList: true,
      attributeOldValue: true,
      attributeFilter: ["aria-checked"],
    });
    reviewHistory = () => {
      observer.disconnect();
      return { removed, mounted, changes };
    };
  },
  reviewHistory: () => reviewHistory(),
  ready: () =>
    root.stores.connection.getState().wsStatus === "connected" &&
    root.stores.drafts.getState().fileLimits?.maxPhotoSetBytes !== undefined,
  /** The socket is open and its first frame has not arrived. */
  unsettled: () => {
    const { wsStatus, awaitingFirstFrame } = root.stores.connection.getState();
    return wsStatus === "connected" && awaitingFirstFrame === true;
  },
  /** Nothing of the photos is waited for any more: they are ready, or left with their message. */
  photosReady: () => (photosOnScreen()?.send ?? "ready") === "ready",
  photosHeld: () => photosOnScreen()?.held === true,
  cameras: () => cameras.map((track) => track.readyState),
  camerasAtExit: () => JSON.parse(sessionStorage.getItem("cameras-at-exit") ?? "[]") as string[],
  asked: () => asked,
  atAsk: (then: () => void) => {
    atAsk = then;
  },
  refuse: (name: string) => {
    refusal = name;
  },
  exposures: () => exposures,
  releaseRead: () => releaseRead!(),
  /** A repeatable, detailed image large enough to clear the first 1.5 MB reservation in a four-photo set. */
  async fixedPhotos() {
    const context = new OffscreenCanvas(1024, 1024).getContext("2d")!;
    const image = context.createImageData(1024, 1024);
    let seed = 924;
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      image.data[i] = seed & 255;
      image.data[i + 1] = (seed >>> 8) & 255;
      image.data[i + 2] = (seed >>> 16) & 255;
      image.data[i + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    fixedPicture = await context.canvas.convertToBlob({ type: "image/jpeg", quality: 0.91 });
    const { reducePhoto } = await import("../../src/lib/photo-reduce.js");
    return (await reducePhoto(fixedPicture)).bytes;
  },
  slowCamera: () => {
    slow = true;
  },
  /** The camera's next pictures can't be read. The page finds out when `spoiledShow` is called. */
  spoil: () => {
    let go = () => {};
    const wait = new Promise<void>((resolve) => (go = resolve));
    spoiled = { wait, go };
  },
  spoiledShow: () => {
    spoiled?.go();
    spoiled = null;
  },
  urls: () => ({ now: urls.size, most: mostUrls, revocations: [...revocations.values()] }),
  /** Full-size pictures that something on this page still holds. */
  async heldPictures() {
    await collectGarbage();
    return pictures.filter((picture) => picture.deref()).length;
  },
  /** The longest side of each small copy that something on this page still holds. */
  async heldCopies() {
    await collectGarbage();
    const sides: number[] = [];
    for (const copy of copies.flatMap((held) => held.deref() ?? [])) {
      const { width, height } = await createImageBitmap(copy);
      sides.push(Math.max(width, height));
    }
    return sides;
  },
  /** Count the actual drawings independently of the uploads and the URL spy. */
  thumbnails: () =>
    draftPhotos()
      ?.capture?.state()
      .photos.filter((photo) => photo.thumb.startsWith("data:image/")).length ?? 0,
  /** Follow the same capture after removal without keeping it alive. */
  watchThumbnails() {
    const ref = new WeakRef(draftPhotos()!.capture!);
    return async () => {
      await collectGarbage();
      const state = ref.deref()?.state();
      return {
        strip:
          state?.photos.filter((photo) => photo.thumb.startsWith("data:image/jpeg")).length ?? 0,
        last: state?.last?.src?.startsWith("data:image/jpeg") ?? false,
      };
    };
  },
  /** The work kept on this device is up to date. */
  saved: () => !root.localWork!.status.getState().pending,
  session: () => root.stores.chat.getState().activeSessionId,
  /** The chat on screen has a draft, or the host has yet to delete it. */
  hasDraft() {
    const { drafts, idFor } = root.stores.drafts.getState();
    return idFor(root.stores.chat.getState().activeSessionId) in drafts;
  },
  /** What the session list's row does (`handleSessionResume`), and New chat. */
  show(sessionId: string | null) {
    const chat = root.stores.chat.getState();
    chat.clearMessages();
    if (!sessionId) return;
    chat.setActiveSession(sessionId);
    root.connection.send({ type: "session_resume", sessionId });
  },
  /** The photo set in a chat's draft, as the draft lists it; the chat on screen when left out. */
  set(sessionId = root.stores.chat.getState().activeSessionId) {
    const { drafts, idFor } = root.stores.drafts.getState();
    const file = photoSetOf(drafts[idFor(sessionId)]);
    return file ? { fileId: file.fileId, ...file.photoSet! } : null;
  },
  /** The draft hears of another page's change to its set. */
  seen({ file }: PhotoSetResponse) {
    draftPhotos()!.capture!.seen(file);
  },
  /** The host's limits, with another one for a photo set. */
  limit(maxPhotoSetBytes: number | undefined) {
    root.stores.drafts.setState(({ fileLimits }) => ({
      fileLimits: { ...fileLimits!, maxPhotoSetBytes },
    }));
  },
  /** An inline image, as a draft saved before the host took files has it. */
  olderImage() {
    const { drafts } = root.stores;
    const { idFor, edit } = drafts.getState();
    const session = root.stores.chat.getState().activeSessionId;
    const data = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    edit(idFor(session), session, {
      attachments: [
        {
          attachment: { mediaType: "image/gif", data },
          previewUrl: `data:image/gif;base64,${data}`,
          bytes: 43,
          name: "older.gif",
        },
      ],
    });
  },
  /** Loads the file with capture mode, unless it is lost. Also after a reload. */
  code: (path: string): Promise<unknown> =>
    sessionStorage.getItem("code-lost")
      ? Promise.reject(new TypeError("Failed to fetch dynamically imported module"))
      : import(path),
  loseCode: (lost: boolean) => sessionStorage.setItem("code-lost", lost ? "yes" : ""),
  /** One call of the app to the host. */
  call: () => void root.request("/api/status").catch(() => {}),
  /** Another page of the app takes the chat's place. */
  leaveChat: () => setMounted(false),
  openChat: () => setMounted(true),
  /** Replace the chat in one commit without changing its draft. */
  remountChat: () => remountChat(),
  dispose: () => root.dispose(),
  /** What a sign-out would delete, as its warning says it. */
  loss: () => root.localWorkFlow.loss(),
  async signOut() {
    await root.localWorkFlow.signOut(await photosPage.loss(), false);
  },
};
export type PhotosPage = typeof photosPage;
Object.assign(window, { photosPage });

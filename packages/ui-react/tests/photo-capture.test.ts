import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { resolveObjectURL } from "node:buffer";
import type { AttachmentFile, PhotoSetResponse } from "@schlessera/brain-ui-sdk/protocol";
import type { PhotoCamera, PhotoCameraState } from "../src/lib/photo-camera.ts";
import { createPhotoCapture, type PhotoCapture } from "../src/lib/photo-capture.ts";
import type { PhotoSetApi } from "../src/lib/photo-set-api.ts";
import { photoSetFile, SET_ID } from "./photo-set-fixtures.ts";

// Capture mode without a screen (#6585): the labels of the ships at Ithaca,
// photographed one after another against an in-memory host. Scripted camera,
// clock and connection; no network.

const PHOTO = 500_000;
const DRAFT = "draft-harbour";

/** A held call: the test answers it when it wants to. */
type Gate = { open(): void; wait: Promise<void> };
const gate = (): Gate => {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { open, wait };
};
/** Every promise continuation queued before it has run. */
const turn = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

let created: ReturnType<typeof spyOn>;
let revoked: ReturnType<typeof spyOn>;
const captures: PhotoCapture[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  created = spyOn(URL, "createObjectURL");
  revoked = spyOn(URL, "revokeObjectURL");
});
afterEach(() => {
  for (const capture of captures.splice(0)) capture.dispose();
  created.mockRestore();
  revoked.mockRestore();
  vi.useRealTimers();
});
const liveUrls = () => created.mock.calls.length - revoked.mock.calls.length;

/** The host's photo-set routes as #6581 has them, for one draft. */
function createHost(start: { stored?: number; finished?: boolean } = {}) {
  const stored = new Map<number, { key: string; takenAt: number | null; bytes?: number }>();
  for (let n = 1; n <= (start.stored ?? 0); n++)
    stored.set(n, { key: `before-${n}`, takenAt: null });
  /** The keys of deleted photos: the host knows a photo by its key, not by its number. */
  const gone = new Set<string>();
  const host = {
    stored,
    deleted: new Set<number>(),
    lastNumber: start.stored ?? 0,
    finished: start.finished ?? false,
    /** Every call, in order: `PUT 1`, `DELETE 7`, `reopen`. */
    calls: [] as string[],
    /** The answer to give instead of the route's own, by call. */
    refuse: new Map<string, { status: number; body?: Record<string, unknown> }>(),
    /** Calls that wait before the host sees them. */
    hold: new Map<string, Gate>(),
    /** Calls the host carries out, whose answer never arrives (0), or a proxy gives up on (502), each once. */
    lose: new Map<string, number>(),
    /** Calls the host carries out at once, and answers when the test says so. */
    late: new Map<string, Gate>(),
    /** Another device deletes a photo. */
    drop(number: number) {
      gone.add(stored.get(number)!.key);
      stored.delete(number);
      host.deleted.add(number);
    },
    space: 1_000_000_000,
    /** Another page sent the set (`sent`), or its message waits for the agent (`held`). */
    out: null as "sent" | "held" | null,
    setId: SET_ID,
    file: (): AttachmentFile => ({
      ...photoSetFile(stored.size, stored.size * PHOTO, host.lastNumber),
      fileId: host.setId,
      photoSet: {
        state: host.finished ? "finished" : "open",
        count: stored.size,
        bytes: stored.size * PHOTO,
        lastNumber: host.lastNumber,
      },
    }),
  };
  const answer = (): PhotoSetResponse => ({
    file: host.file(),
    draft: stored.size || host.lastNumber ? { draftId: DRAFT, revision: 1 } : null,
    space: { bytes: host.space, bound: "pool" },
  });
  async function call<T>(name: string, route: () => T) {
    host.calls.push(name);
    await host.hold.get(name)?.wait;
    const refusal = host.refuse.get(name);
    if (refusal) return { ok: false as const, status: refusal.status, body: refusal.body ?? {} };
    const value = route();
    await host.late.get(name)?.wait;
    const lost = host.lose.get(name);
    host.lose.delete(name);
    if (lost !== undefined) return { ok: false as const, status: lost, body: {} };
    return value && typeof value === "object" && "status" in value
      ? (value as unknown as { ok: false; status: number; body: Record<string, unknown> })
      : { ok: true as const, value };
  }
  const closed = (reason: string = host.out ?? "finished") => ({
    ok: false,
    status: 409,
    body: { error: "PHOTO_SET_CLOSED", reason },
  });
  const api = {
    create: (draftId, sessionId) =>
      call(`create ${draftId} ${sessionId}`, () => {
        // The next message has no set yet.
        if (host.out) {
          stored.clear();
          host.deleted.clear();
          Object.assign(host, {
            out: null,
            finished: false,
            lastNumber: 0,
            setId: crypto.randomUUID(),
          });
        }
        return answer();
      }),
    put: (_set, number, { key, capturedAt }) =>
      call(`PUT ${number}`, () => {
        if (host.finished || host.out) return closed();
        if (gone.has(key)) return { ok: false, status: 410, body: { error: "PHOTO_DELETED" } };
        const had = stored.get(number);
        if (had ? had.key !== key : host.deleted.has(number))
          return {
            ok: false,
            status: 409,
            body: { error: "PHOTO_NUMBER_TAKEN", lastNumber: host.lastNumber },
          };
        stored.set(number, { key, takenAt: capturedAt });
        host.lastNumber = Math.max(host.lastNumber, number);
        return answer();
      }),
    remove: (set, number) =>
      call(`DELETE ${number}`, () => {
        // The message with that set went out, and the next one has its own.
        if (set !== host.setId) return closed("sent");
        if (host.finished || host.out) return closed();
        host.drop(number);
        return answer();
      }),
    reopen: () =>
      call("reopen", () => {
        if (host.out) return closed();
        host.finished = false;
        return answer();
      }),
    list: (set) =>
      call("list", () => {
        if (set !== host.setId) return { ok: false, status: 404, body: { error: "NOT_FOUND" } };
        return {
          ...answer(),
          photos: [...stored]
            .sort(([a], [b]) => a - b)
            .map(([number, { bytes = PHOTO }]) => ({
              number,
              name: "",
              bytes,
              sha256: "",
              width: 1,
              height: 1,
              capturedAt: null,
            })),
          deleted: [...host.deleted],
          sheets: [],
        };
      }),
  } as PhotoSetApi;
  /** The copies each finish was given, as `number: text`. */
  const copies: string[][] = [];
  const finish = async (_set: string, given: ReadonlyMap<number, Blob>) => {
    copies.push(
      await Promise.all([...given].map(async ([n, copy]) => `${n}: ${await copy.text()}`)),
    );
    return call("finish", () => {
      host.finished = true;
      return answer();
    });
  };
  return Object.assign(host, { api, finish, copies });
}

interface SceneOptions {
  host?: ReturnType<typeof createHost>;
  thumb?: () => Promise<string | undefined>;
  /** Continue the set the host has. */
  found?: boolean;
  lost?: number[];
  maxBytes?: number;
  /** A photo the test takes and processes itself, instead of at once. */
  manual?: { camera?: boolean; processing?: boolean };
}

function scene({
  host = createHost(),
  thumb = async () => "data:thumb",
  found,
  lost,
  maxBytes = 150_000_000,
  manual,
}: SceneOptions = {}) {
  let online = true;
  let relink = () => {};
  let state: PhotoCameraState = "off";
  let hooks!: { changed(): void; stopping(video: HTMLVideoElement | null): void };
  const video = { video: true } as unknown as HTMLVideoElement;
  const camera = {
    /** Answers a photo that was asked for; null when the camera went. */
    takes: [] as ((photo: Blob | null) => void)[],
    become(next: PhotoCameraState) {
      state = next;
      hooks.changed();
    },
  };
  const reducing: { source: unknown; done(ok?: boolean): void }[] = [];
  const draft = {
    alone: 0,
    answers: [] as { count: number; moved: boolean }[],
    left: [] as string[],
    gone: [] as string[],
    sent: [] as string[],
    deleted: [] as string[],
    target: { draftId: DRAFT, sessionId: null as string | null },
  };
  const live = new Set<Blob>();
  let clock = 1_000;
  let taken = 0;
  const capture = createPhotoCapture({
    api: {
      ...host.api,
      put: (setId, number, photo, signal) => {
        live.add(photo.blob);
        return host.api.put(setId, number, photo, signal);
      },
    },
    camera: (options): PhotoCamera => {
      hooks = options;
      return {
        get state() {
          return state;
        },
        torch: undefined,
        start: () => camera.become("ready"),
        stop: (as = "off") => {
          if (state === "ready") hooks.stopping(video);
          camera.become(as);
        },
        setTorch() {},
        show() {},
        take: () =>
          manual?.camera
            ? new Promise((resolve, reject) =>
                camera.takes.push((photo) =>
                  photo ? resolve(photo) : reject(new Error("the camera stopped")),
                ),
              )
            : Promise.resolve(new Blob(["full size"])),
      };
    },
    reduce: (source) =>
      new Promise((resolve, reject) => {
        const done = (ok = true) => {
          if (!ok) return reject(new Error("black"));
          const blob = new Blob(["reduced"]);
          const copy = new Blob([`shot ${++taken}`]);
          resolve({ blob, width: 4, height: 3, bytes: PHOTO, capturedAt: null, copy });
        };
        if (manual?.processing) reducing.push({ source, done });
        else done();
      }),
    thumb,
    finish: host.finish,
    draft: {
      async alone(run) {
        draft.alone++;
        await run(draft.target);
        draft.alone--;
      },
      answered: ({ file }, moved) => draft.answers.push({ count: file.photoSet!.count, moved }),
      remove: (setId) => draft.left.push(setId),
      removed: () => false,
      gone: (setId) => draft.gone.push(setId),
      sent: (setId) => draft.sent.push(setId),
      deleted: (draftId) => draft.deleted.push(draftId),
    },
    link: {
      online: () => online,
      subscribe: (changed) => {
        relink = changed;
        return () => {};
      },
    },
    photoUrl: (setId, number) => `/photos/${setId}/${number}`,
    maxBytes,
    now: () => ++clock,
    set: found ? host.file() : undefined,
    lost,
  });
  captures.push(capture);
  return {
    host,
    capture,
    camera,
    reducing,
    draft,
    video,
    state: capture.state,
    connect(next: boolean) {
      online = next;
      relink();
    },
    /** Presses the shutter, lets everything that can happen at once happen, and says which presses took a photo. */
    async press(times = 1) {
      const took: boolean[] = [];
      for (let i = 0; i < times; i++) {
        took.push(capture.shutter());
        await turn();
      }
      return took;
    },
  };
}
const puts = (host: { calls: string[] }) => host.calls.filter((call) => call.startsWith("PUT"));
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("the local photo before its thumbnail is ready (#6834)", () => {
  test.each(["stored first", "drawn first"])("%s keeps both previews local", async (order) => {
    const upload = gate();
    const drawing = gate();
    const s = scene({ thumb: () => drawing.wait.then(() => "data:thumb") });
    s.host.hold.set("PUT 1", upload);
    s.capture.open();
    await s.press();
    const url = s.state().photos[0]!.src;
    expect(url).toStartWith("blob:");
    const previews = () => [s.state().last?.src, s.state().photos[0]?.thumb];
    expect(previews()).toEqual([url, url]);
    if (order === "stored first") {
      upload.open();
      await turn();
      expect(s.state().status.state).toBe("stored");
      expect(previews()).toEqual([url, url]);
      expect(liveUrls()).toBe(1);
      drawing.open();
    } else {
      drawing.open();
      await turn();
      expect(previews()).toEqual(["data:thumb", "data:thumb"]);
      expect(s.state().photos[0]!.src).toBe(url);
      expect(liveUrls()).toBe(1);
      upload.open();
    }
    await turn();
    expect(previews()).toEqual(["data:thumb", "data:thumb"]);
    expect(s.state().photos[0]!.src).toBe(`/photos/${SET_ID}/1`);
    expect(revoked.mock.calls).toEqual([[url]]);
  });

  test.each(["no picture", "rejection"])("%s falls back to the stored photo", async (failure) => {
    const drawing = gate();
    const s = scene({
      thumb: async () => {
        await drawing.wait;
        if (failure === "rejection") throw new Error("Cannot decode the photo");
        return undefined;
      },
    });
    s.capture.open();
    await s.press();
    const url = s.state().last!.src;
    expect(liveUrls()).toBe(1);
    drawing.open();
    await turn();
    const stored = `/photos/${SET_ID}/1`;
    expect([s.state().last?.src, s.state().photos[0]?.thumb]).toEqual([stored, stored]);
    expect(revoked.mock.calls).toEqual([[url]]);
  });

  test.each(["delete", "delete elsewhere", "remove set", "dispose"])(
    "%s revokes the address once, before a late thumbnail",
    async (action) => {
      const drawing = gate();
      const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
      s.capture.open();
      await s.press();
      const url = s.state().last!.src;
      expect(liveUrls()).toBe(1);
      if (action === "delete") s.capture.remove(1);
      else if (action === "delete elsewhere") {
        s.host.drop(1);
        s.capture.seen(s.host.file());
      } else if (action === "remove set") await s.capture.discard();
      else s.capture.dispose();
      await turn();
      expect(revoked.mock.calls).toEqual([[url]]);
      const before = s.state();
      drawing.open();
      await turn();
      expect(s.state()).toBe(before);
      s.capture.dispose();
      expect(revoked.mock.calls).toEqual([[url]]);
    },
  );

  test.each(["before", "after"])(
    "returning %s the upload answer restores both previews",
    async (when) => {
      const upload = gate();
      const drawing = gate();
      const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
      s.host.hold.set("PUT 1", upload);
      s.capture.open();
      await s.press();
      const original = s.state().last!.src!;
      s.capture.close("leave");
      expect(resolveObjectURL(original)).toBeUndefined();
      if (when === "before") s.capture.open();
      upload.open();
      await turn();
      if (when === "after") s.capture.open();
      expect(s.state().status.state).toBe("stored");
      const returned = s.state().last!.src!;
      expect(returned).toStartWith("blob:");
      expect(s.state().photos[0]!.thumb).toBe(returned);
      expect(await resolveObjectURL(returned)?.text()).toBe("reduced");
      drawing.open();
      await turn();
      expect(s.state().last!.src).toBe("data:late");
      expect(s.state().photos[0]!.thumb).toBe("data:late");
      expect(revoked.mock.calls).toEqual([[original], [returned]]);
    },
  );

  test("processing while away waits for the draft view to make a local preview", async () => {
    const drawing = gate();
    const s = scene({
      manual: { processing: true },
      thumb: () => drawing.wait.then(() => "data:late"),
    });
    s.capture.open();
    await s.press();
    s.capture.close("leave");
    s.reducing[0]!.done();
    await turn();
    expect(s.state().status.state).toBe("stored");
    expect(created).not.toHaveBeenCalled();
    const unmount = s.capture.mountView();
    const url = s.state().photos[0]!.thumb;
    expect(await resolveObjectURL(url)?.text()).toBe("reduced");
    s.capture.open();
    expect(s.state().last?.src).toBe(url);
    expect(created).toHaveBeenCalledTimes(1);
    drawing.open();
    await turn();
    expect(revoked.mock.calls).toEqual([[url]]);
    unmount();
  });

  test("only the last draft view to leave stops the camera and releases the preview", async () => {
    const drawing = gate();
    const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
    const unmount = s.capture.mountView();
    s.capture.open();
    await s.press();
    const url = s.state().last!.src!;
    const leaveReplacement = s.capture.mountView();
    unmount();
    expect(s.state()).toMatchObject({ open: true, camera: "ready", last: { src: url } });
    expect(await resolveObjectURL(url)?.text()).toBe("reduced");
    leaveReplacement();
    expect(s.state()).toMatchObject({ open: false, camera: "off" });
    expect(revoked.mock.calls).toEqual([[url]]);
    drawing.open();
    await turn();
    expect(revoked.mock.calls).toEqual([[url]]);
  });

  test("a cached page keeps local previews off through upload and a view replacement", async () => {
    const drawing = gate();
    const upload = gate();
    const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
    s.host.hold.set("PUT 1", upload);
    const leave = s.capture.mountView();
    s.capture.open();
    await s.press();
    const original = s.state().last!.src!;
    s.capture.stopCamera("leave");
    expect(revoked.mock.calls).toEqual([[original]]);
    expect(s.state().last?.src).toBeUndefined();
    upload.open();
    await turn();
    expect(s.state().status.state).toBe("stored");
    expect(s.state().last?.src, "NO_HOST_PREVIEW_WHILE_AWAY").toBeUndefined();
    expect(s.state().photos).toEqual([]);
    const leaveReplacement = s.capture.mountView();
    leave();
    expect(created, "NO_PREVIEW_BEFORE_PAGESHOW").toHaveBeenCalledTimes(1);
    s.capture.restorePreviews();
    s.capture.restorePreviews();
    const restored = s.state().last!.src!;
    expect(await resolveObjectURL(restored)?.text()).toBe("reduced");
    expect(s.state().photos[0]?.thumb).toBe(restored);
    expect(s.state().camera).toBe("stopped");
    expect(created).toHaveBeenCalledTimes(2);
    leaveReplacement();
    expect(revoked.mock.calls).toEqual([[original], [restored]]);
    s.capture.restorePreviews();
    expect(created).toHaveBeenCalledTimes(2);
    drawing.open();
    await turn();
    expect(revoked.mock.calls).toEqual([[original], [restored]]);
  });

  test("late replies cannot change the composer or Last preview while the page is away", async () => {
    const upload = gate();
    const drawing = gate();
    const s = scene({ thumb: () => drawing.wait.then(() => undefined) });
    const leave = s.capture.mountView();
    s.capture.open();
    s.host.hold.set("PUT 1", upload);
    await s.press();
    const url = s.state().last!.src;
    s.capture.stopCamera("leave");
    const replacement = s.capture.mountView();
    leave();
    expect(s.state()).toMatchObject({
      count: 1,
      status: { state: "uploading", photos: 1 },
      camera: "stopped",
    });
    upload.open();
    drawing.open();
    await turn();
    expect(s.state().status.state).toBe("stored");
    expect(s.state().last?.src, "NO_LATE_CAMERA_PREVIEW").toBeUndefined();
    expect(s.state().photos, "NO_LATE_COMPOSER_PREVIEW").toEqual([]);
    s.host.stored.set(2, { key: "another phone", takenAt: null });
    s.host.lastNumber = 2;
    s.capture.seen(s.host.file());
    await turn();
    expect(s.state()).toMatchObject({ count: 2, last: { number: 2 }, status: { state: "stored" } });
    expect(s.state().photos, "NO_REMOTE_PREVIEW_WHILE_AWAY").toEqual([]);
    expect(s.state().last?.src).toBeUndefined();
    s.capture.restorePreviews();
    expect(s.state().photos.map((p) => p.thumb)).toEqual([
      `/photos/${SET_ID}/1`,
      `/photos/${SET_ID}/2`,
    ]);
    expect(s.state().last?.src).toBe(`/photos/${SET_ID}/2`);
    expect(s.state().camera).toBe("stopped");
    replacement();
    expect(created).toHaveBeenCalledTimes(1);
    expect(revoked.mock.calls).toEqual([[url]]);
  });

  test("late replies cannot show part of a review while the page is away", async () => {
    const upload = gate();
    const drawing = gate();
    let number = 0;
    const s = scene({
      thumb: async () => {
        if (++number === 2) await drawing.wait;
        return "data:thumb";
      },
    });
    s.host.hold.set("PUT 2", upload);
    const leave = s.capture.mountView();
    s.capture.open();
    await s.press(3);
    s.capture.review(true);
    const numbers = () => s.state().photos.map((p) => p.number);
    expect(numbers()).toEqual([1, 2, 3]);
    const previews = () => s.state().photos.filter((p) => p.src || p.thumb);
    s.capture.stopCamera("leave");
    expect(numbers(), "KEEP_THE_REVIEW_MOUNTED").toEqual([1, 2, 3]);
    expect(previews()).toEqual([]);
    upload.open();
    await turn();
    expect(s.state().status.state).toBe("stored");
    expect(numbers()).toEqual([1, 2, 3]);
    expect(previews(), "NO_PARTIAL_REVIEW").toEqual([]);
    drawing.open();
    await turn();
    expect(numbers()).toEqual([1, 2, 3]);
    expect(previews(), "WAIT_FOR_PAGESHOW").toEqual([]);
    expect(s.state().last?.src).toBeUndefined();
    s.capture.restorePreviews();
    expect(numbers()).toEqual([1, 2, 3]);
    expect(s.state().photos[1]?.thumb).toBe("data:thumb");
    expect(s.state().camera).toBe("stopped");
    expect(created).toHaveBeenCalledTimes(3);
    leave();
  });

  test.each(["discard", "dispose"])(
    "a %s while the page is away prevents restoration",
    async (end) => {
      const drawing = gate();
      const upload = gate();
      const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
      s.host.hold.set("PUT 1", upload);
      const leave = s.capture.mountView();
      s.capture.open();
      await s.press();
      s.capture.stopCamera("leave");
      const done = s.capture[end]();
      const before = s.state();
      s.capture.restorePreviews();
      expect(s.state()).toBe(before);
      expect(created).toHaveBeenCalledTimes(1);
      expect(liveUrls()).toBe(0);
      drawing.open();
      upload.open();
      await done;
      leave();
      expect(liveUrls()).toBe(0);
    },
  );

  test("offline discard frees both previews and retries only the uncertain upload", async () => {
    const drawing = gate();
    const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
    const put = spyOn(s.host.api, "put");
    s.host.lose.set("PUT 1", 0);
    s.capture.open();
    await s.press();
    s.connect(false);
    await s.press();
    const urls = s.state().photos.map((p) => p.src);
    expect(await Promise.all(urls.map((url) => resolveObjectURL(url)?.text()))).toEqual([
      "reduced",
      "reduced",
    ]);
    const first = put.mock.calls[0]![2];
    expect(s.draft.alone).toBe(1);
    const removed = s.capture.discard();
    expect(urls.map((url) => resolveObjectURL(url))).toEqual([undefined, undefined]);
    const leave = s.capture.mountView();
    leave();
    drawing.open();
    await turn();
    expect(revoked.mock.calls).toEqual(urls.map((url) => [url]));
    expect(s.draft.left).toEqual([]);
    expect(s.draft.alone).toBe(1);
    expect(liveUrls()).toBe(0);
    expect(puts(s.host)).toEqual(["PUT 1"]);
    s.connect(true);
    await removed;
    expect(s.host.calls).toEqual([`create ${DRAFT} null`, "PUT 1", "PUT 1"]);
    const retry = put.mock.calls[1]![2];
    expect(retry.key).toBe(first.key);
    expect(retry.blob).toBe(first.blob);
    expect(await retry.blob.text()).toBe("reduced");
    expect([...s.host.stored.keys()]).toEqual([1]);
    expect(s.host.deleted.size).toBe(0);
    expect(s.draft.left).toEqual([SET_ID]);
    expect(s.draft.alone).toBe(0);
    expect(revoked.mock.calls).toEqual(urls.map((url) => [url]));
  });

  test.each(["discard", "dispose"])(
    "%s clears completed thumbnails from the snapshot",
    async (end) => {
      const s = scene();
      s.host.lose.set("PUT 1", 0);
      s.capture.open();
      await s.press();
      s.connect(false);
      await s.press();
      s.capture.close();
      expect(s.state().photos.map((p) => p.thumb)).toEqual(["data:thumb", "data:thumb"]);
      expect(s.state().last?.src).toBe("data:thumb");
      const done = s.capture[end]();
      expect(s.state().photos).toEqual([]);
      expect(s.state().last).toBeUndefined();
      s.connect(true);
      await done;
      expect(puts(s.host)).toEqual(end === "discard" ? ["PUT 1", "PUT 1"] : ["PUT 1"]);
    },
  );

  test("discard while the set is being created leaves no upload to start", async () => {
    const s = scene();
    const creating = gate();
    s.host.hold.set(`create ${DRAFT} null`, creating);
    s.capture.open();
    await s.press(2);
    expect(s.draft.alone).toBe(1);
    const removed = s.capture.discard();
    expect(liveUrls()).toBe(0);
    creating.open();
    await removed;
    expect(s.host.calls).toEqual([`create ${DRAFT} null`]);
    expect(s.draft.alone).toBe(0);
  });

  test("discard during the first PUT keeps the actual photo even when it was taken second", async () => {
    const s = scene({ manual: { processing: true } });
    const put = spyOn(s.host.api, "put");
    const upload = gate();
    s.host.late.set("PUT 2", upload);
    s.host.lose.set("PUT 2", 0);
    s.capture.open();
    await s.press(2);
    s.reducing[1]!.done();
    await turn();
    s.reducing[0]!.done();
    await turn();
    expect(puts(s.host)).toEqual(["PUT 2"]);
    const first = put.mock.calls[0]![2];
    s.connect(false);
    const removed = s.capture.discard();
    upload.open();
    await turn();
    expect(liveUrls()).toBe(0);
    expect(s.draft.alone).toBe(1);
    s.connect(true);
    await removed;
    expect(s.host.calls).toEqual([`create ${DRAFT} null`, "PUT 2", "PUT 2"]);
    const retry = put.mock.calls[1]![2];
    expect(retry.key).toBe(first.key);
    expect(retry.blob).toBe(first.blob);
    expect([...s.host.stored.keys()]).toEqual([2]);
    expect(s.draft.left).toEqual([SET_ID]);
  });

  test("leaving releases the preview immediately while the upload finishes", async () => {
    const upload = gate();
    const drawing = gate();
    const s = scene({ thumb: () => drawing.wait.then(() => "data:late") });
    s.host.hold.set("PUT 1", upload);
    s.capture.open();
    await s.press();
    const url = s.state().last!.src;
    s.capture.close("leave");
    expect(revoked.mock.calls).toEqual([[url]]);
    upload.open();
    await turn();
    expect(s.host.stored.size).toBe(1);
    expect(revoked.mock.calls).toEqual([[url]]);
    drawing.open();
    await turn();
    expect(s.state().photos, "NO_PREVIEW_BEFORE_REMOUNT").toEqual([]);
    expect(s.state().last?.src).toBeUndefined();
    const leave = s.capture.mountView();
    expect(s.state().photos[0]?.thumb).toBe("data:late");
    expect(s.state().last?.src).toBe("data:late");
    leave();
    expect(created).toHaveBeenCalledTimes(1);
    expect(revoked.mock.calls).toEqual([[url]]);
  });
});

describe("taking photos", () => {
  test("thirty photos, one deleted and Finish leave 29 on the host in the order they were taken", async () => {
    const s = scene();
    s.capture.open();
    await s.press(30);
    s.capture.remove(7);
    s.capture.close();
    await turn();

    const taken = [...s.host.stored];
    expect(taken.map(([number]) => number)).toEqual([...range(1, 6), ...range(8, 30)]);
    const times = taken.map(([, photo]) => photo.takenAt!);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(s.host.calls.at(-1)).toBe("finish");
    expect(s.host.copies, "the overview needs no download").toEqual([
      taken.map(([number]) => `${number}: shot ${number}`),
    ]);
    expect(s.state()).toMatchObject({
      open: false,
      camera: "off",
      count: 29,
      added: 29,
      send: "ready",
    });
  });

  test("the shutter takes five more photos while an upload is still out", async () => {
    const s = scene();
    s.host.hold.set("PUT 1", gate());
    s.capture.open();
    await s.press();
    await s.press(5);
    expect(s.state()).toMatchObject({ count: 6, last: { number: 6 } });
    expect(s.state().status).toEqual({ state: "uploading", photos: 6 });
    expect(s.host.stored.size).toBe(0);

    s.host.hold.get("PUT 1")!.open();
    await turn();
    expect([...s.host.stored.keys()].sort((a, b) => a - b)).toEqual(range(1, 6));
    expect(s.state().status).toEqual({ state: "stored" });
  });

  test("presses while the camera still gives a photo are taken one after another", async () => {
    const s = scene({ manual: { camera: true } });
    s.capture.open();
    await s.press(3);
    expect({ asked: s.camera.takes.length, count: s.state().count }).toEqual({
      asked: 1,
      count: 0,
    });
    for (let i = 0; i < 3; i++) {
      s.camera.takes[i]!(new Blob(["photo"]));
      await turn();
    }
    expect({ asked: s.camera.takes.length, count: s.state().count }).toEqual({
      asked: 3,
      count: 3,
    });
  });

  test("a press is a photo that is only here from the start, while the camera still gives it", async () => {
    const s = scene({ manual: { camera: true } });
    s.capture.open();
    expect(s.capture.unstored()).toEqual([]);
    await s.press(2);
    expect(s.capture.unstored()).toEqual([1, 2]);
    for (const left of [[2], []]) {
      s.camera.takes.at(-1)!(new Blob(["photo"]));
      await turn();
      expect(s.capture.unstored()).toEqual(left);
    }
  });

  test("a press the camera still owes is served by its last picture when the screen closes", async () => {
    const s = scene({ manual: { camera: true, processing: true } });
    s.capture.open();
    await s.press(2);
    s.capture.close();
    s.camera.takes[0]!(new Blob(["too late"]));
    await turn();
    expect(s.reducing.map((r) => r.source)).toEqual([s.video, s.video]);
    expect(s.state()).toMatchObject({ camera: "off", count: 2, added: 2 });
  });

  test("a press on a camera that was started again does not wait for the one before", async () => {
    const s = scene({ manual: { camera: true } });
    s.capture.open();
    await s.press();
    s.capture.close();
    s.capture.open();
    await s.press();
    expect(s.camera.takes, "one photo is asked for at a time").toHaveLength(1);
    s.camera.takes[0]!(null);
    await turn();
    expect(s.camera.takes).toHaveLength(2);
    s.camera.takes[1]!(new Blob(["full size"]));
    await turn();
    expect(s.state()).toMatchObject({ count: 2, status: { state: "stored" } });
  });

  test("with six photos in processing one more press waits, and the next ones are not taken", async () => {
    const s = scene({ manual: { processing: true } });
    s.capture.open();
    expect(await s.press(9)).toEqual([...Array<boolean>(7).fill(true), false, false]);
    expect(s.state()).toMatchObject({ count: 6, catchingUp: true });
    s.reducing[0]!.done();
    await turn();
    expect(s.state()).toMatchObject({ count: 7, catchingUp: true });
    s.reducing[1]!.done();
    await turn();
    expect(s.state()).toMatchObject({ count: 7, catchingUp: false });
  });

  test("a photo that cannot be processed is named, and its number is not used again", async () => {
    const s = scene({ manual: { processing: true } });
    s.capture.open();
    await s.press(2);
    s.reducing[0]!.done();
    s.reducing[1]!.done(false);
    await turn();
    await s.press();
    expect(s.state().failures).toEqual([{ number: 2, reason: "not-processed" }]);
    expect(s.state()).toMatchObject({ count: 2, last: { number: 3 } });
  });

  test("the shutter stops before the set is over its limit, and keeps every photo it took", async () => {
    // Room for four photos of this size, with the margin kept for a larger one.
    const s = scene({ maxBytes: 4.3 * PHOTO });
    s.capture.open();
    await s.press(9);
    expect(s.state()).toMatchObject({ count: 4, full: true, failures: [] });
    expect([...s.host.stored.keys()]).toEqual(range(1, 4));
  });

  test("a photo of the phone's own camera app joins the set at the next number", async () => {
    const s = scene();
    s.capture.open();
    await s.press(2);
    s.camera.become("blocked");
    s.capture.add([new Blob(["from the camera app"])]);
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1, 2, 3]);
    expect(s.state()).toMatchObject({ open: true, count: 3 });
  });
});

describe("the way to the host", () => {
  test("offline photos wait, are not called stored, and are sent once when the connection is back", async () => {
    const s = scene();
    s.capture.open();
    await s.press(2);
    s.connect(false);
    await s.press(3);
    expect(s.state().status).toEqual({ state: "offline", photos: 3 });
    expect(s.state().photos.map((p) => p.state)).toEqual([
      "stored",
      "stored",
      "offline",
      "offline",
      "offline",
    ]);
    expect(puts(s.host)).toEqual(["PUT 1", "PUT 2"]);

    s.connect(true);
    await turn();
    expect(puts(s.host)).toEqual(["PUT 1", "PUT 2", "PUT 3", "PUT 4", "PUT 5"]);
    expect(s.state().status).toEqual({ state: "stored" });
  });

  test("an upload without an answer is checked with the same photo, never taken for stored", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.lose.set("PUT 2", 0);
    await s.press();
    expect(s.state().status).toEqual({ state: "checking", photos: 1 });
    const { key } = s.host.stored.get(2)!;

    vi.advanceTimersByTime(1_000);
    await turn();
    expect(puts(s.host)).toEqual(["PUT 1", "PUT 2", "PUT 2"]);
    expect(s.host.stored.get(2)!.key).toBe(key);
    expect(s.state().status).toEqual({ state: "stored" });
  });

  test("the draft is not saved between a first upload without an answer and its answer", async () => {
    const s = scene();
    s.host.lose.set("PUT 1", 0);
    s.capture.open();
    await s.press();
    expect(s.draft).toMatchObject({ alone: 1, answers: [] });
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(s.draft).toMatchObject({ alone: 0, answers: [{ count: 1, moved: true }] });
  });

  test("a host that fails four times leaves the photo not uploaded, and Retry sends it", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", { status: 503 });
    await s.press();
    for (const pause of [1_000, 2_000, 4_000]) {
      expect(s.state().status).toEqual({ state: "uploading", photos: 1 });
      vi.advanceTimersByTime(pause);
      await turn();
    }
    expect(s.state().failures).toEqual([{ number: 2, reason: "not-uploaded" }]);
    expect(s.state()).toMatchObject({ count: 2, send: "failed" });

    s.host.refuse.clear();
    s.capture.retry();
    await turn();
    expect(s.state()).toMatchObject({ failures: [], status: { state: "stored" } });
  });

  test.each([502, 503])(
    "a first photo the host may have holds the draft until that is known, however often it answers %d",
    async (status) => {
      const s = scene();
      s.host.lose.set("PUT 1", 502);
      s.capture.open();
      await s.press();
      s.host.refuse.set("PUT 1", { status });
      for (const pause of [1_000, 2_000, 4_000, 8_000, 16_000]) {
        vi.advanceTimersByTime(pause);
        await turn();
      }
      expect(s.draft).toMatchObject({ alone: 1, answers: [] });
      expect(s.state()).toMatchObject({ failures: [], status: { state: "checking", photos: 1 } });
      s.host.refuse.clear();
      vi.advanceTimersByTime(30_000);
      await turn();
      expect(s.draft).toMatchObject({ alone: 0, answers: [{ count: 1, moved: true }] });
      expect(s.state().status).toEqual({ state: "stored" });
    },
  );

  test("Retry of another photo does not free the draft while the host may have its first one", async () => {
    const s = scene();
    s.host.refuse.set("PUT 1", { status: 503 });
    s.capture.open();
    await s.press();
    for (const pause of [1_000, 2_000, 4_000]) {
      vi.advanceTimersByTime(pause);
      await turn();
    }
    s.host.lose.set("PUT 2", 502);
    await s.press();
    expect(s.host.stored.has(2)).toBe(true);
    s.host.refuse.set("PUT 2", { status: 503 });
    s.capture.retry(1);
    await turn();
    expect(s.draft).toMatchObject({ alone: 1, answers: [] });
    s.host.refuse.clear();
    vi.advanceTimersByTime(30_000);
    await turn();
    expect(s.draft).toMatchObject({ alone: 0, answers: [{ moved: true }, { moved: false }] });
    expect([...s.host.stored.keys()].sort()).toEqual([1, 2]);
  });

  test("a first photo the host is only too busy for frees the draft between the tries, and gives up", async () => {
    const s = scene();
    s.host.refuse.set("PUT 1", { status: 503 });
    s.capture.open();
    await s.press();
    for (const pause of [1_000, 2_000, 4_000]) {
      expect(s.draft.alone).toBe(0);
      vi.advanceTimersByTime(pause);
      await turn();
    }
    expect(s.draft.alone).toBe(0);
    expect(s.state().failures).toEqual([{ number: 1, reason: "not-uploaded" }]);
  });

  test("a full host turns the shutter off and keeps the photo until Retry", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", { status: 507, body: { error: "ATTACHMENT_CAPACITY" } });
    await s.press(3);
    expect(s.state()).toMatchObject({ count: 2, failures: [{ number: 2, reason: "host-full" }] });
    s.host.refuse.clear();
    s.capture.retry(2);
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1, 2]);
  });

  test("a photo the full set refused goes out again once a deletion made room", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", { status: 413, body: { error: "PHOTO_SET_FULL" } });
    await s.press();
    expect(s.state()).toMatchObject({
      full: true,
      failures: [{ number: 2, reason: "not-stored" }],
    });
    s.host.refuse.clear();
    s.capture.remove(1);
    await turn();
    expect([...s.host.stored.keys()]).toEqual([2]);
    expect(s.state()).toMatchObject({ full: false, failures: [] });
  });

  test("photos whose numbers another device used take the next free ones", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.connect(false);
    await s.press(3);
    s.host.stored.set(4, { key: "another phone", takenAt: null });
    s.host.lastNumber = 4;
    s.connect(true);
    await turn();
    expect([...s.host.stored.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(s.host.stored.get(4)!.key).toBe("another phone");
    expect(s.state()).toMatchObject({ count: 5, last: { number: 5 }, status: { state: "stored" } });
    expect(
      s.state().photos.map((p) => p.number),
      "the other phone's photo is shown as well",
    ).toEqual([1, 2, 3, 4, 5]);
    s.capture.close();
    await turn();
    expect(s.host.copies, "each under its new number, and none for the other phone's").toEqual([
      ["1: shot 1", "2: shot 2", "3: shot 3", "5: shot 4"],
    ]);
  });

  test.each(["arrives last", "never arrives"])(
    "photos whose numbers are taken keep their order when the answer to the first of them %s",
    async (answer) => {
      const s = scene();
      s.capture.open();
      await s.press();
      const [second, third] = [gate(), gate()];
      s.host.hold.set("PUT 2", second);
      s.host.hold.set("PUT 3", third);
      if (answer === "never arrives") s.host.lose.set("PUT 2", 0);
      await s.press(2);
      for (const number of [2, 3])
        s.host.stored.set(number, { key: "another phone", takenAt: null });
      s.host.lastNumber = 3;
      third.open();
      await turn();
      second.open();
      await turn();
      vi.advanceTimersByTime(1_000);
      await turn();
      expect([...s.host.stored.keys()].sort()).toEqual([1, 2, 3, 4, 5]);
      const [fourth, fifth] = [4, 5].map((number) => s.host.stored.get(number)!.takenAt!);
      expect(fourth).toBeLessThan(fifth!);
      expect(s.state()).toMatchObject({ count: 5, status: { state: "stored" } });
    },
  );

  test("a photo on its way keeps its size when the list has another device's with its number", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    const second = gate();
    s.host.hold.set("PUT 2", second);
    await s.press();
    s.host.stored.set(2, { key: "another phone", takenAt: null, bytes: 3 * PHOTO });
    s.host.lastNumber = 2;
    s.capture.seen(s.host.file());
    await turn();
    expect(s.host.calls.at(-1)).toBe("list");
    expect(s.state()).toMatchObject({ count: 2, bytes: 2 * PHOTO });
    second.open();
    await turn();
    expect(s.state()).toMatchObject({ count: 3, bytes: 5 * PHOTO, status: { state: "stored" } });
  });

  test("a photo that counts as not uploaded although the host has it is listed once, not over and over", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.lose.set("PUT 2", 502);
    await s.press();
    s.host.refuse.set("PUT 2", { status: 502 });
    for (const pause of [1_000, 2_000, 4_000]) {
      vi.advanceTimersByTime(pause);
      await turn();
    }
    expect(s.state().status).toEqual({ state: "not-uploaded", photos: 1 });
    vi.advanceTimersByTime(8_000);
    const list = gate();
    s.host.late.set("list", list);
    await s.press();
    // One more would stay out.
    s.host.hold.set("list", gate());
    list.open();
    await turn();
    expect(s.host.calls.filter((call) => call === "list")).toHaveLength(1);
    expect(s.state()).toMatchObject({ count: 3, status: { state: "not-uploaded", photos: 1 } });
  });

  test("a photo the host may have keeps its number when another one's is taken", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    const [second, third] = [gate(), gate()];
    s.host.late.set("PUT 2", second);
    s.host.lose.set("PUT 2", 502);
    s.host.hold.set("PUT 3", third);
    await s.press(2);
    s.host.stored.set(3, { key: "another phone", takenAt: null });
    s.host.lastNumber = 3;
    second.open();
    await turn();
    third.open();
    await turn();
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(
      [...s.host.stored.keys()].sort((a, b) => a - b),
      "stored once",
    ).toEqual([1, 2, 3, 4]);
    expect(s.state()).toMatchObject({ count: 4, status: { state: "stored" } });
  });

  test("a photo the host turned out not to have moves on when its number is taken", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", { status: 502 });
    await s.press();
    s.host.stored.set(2, { key: "another phone", takenAt: null });
    s.host.lastNumber = 2;
    s.host.refuse.clear();
    vi.advanceTimersByTime(1_000);
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1, 2, 3]);
    expect(s.state()).toMatchObject({ count: 3, status: { state: "stored" } });
  });

  test("a photo without an answer is the first of the next set when its message was sent", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", { status: 502 });
    await s.press();
    s.host.out = "sent";
    s.host.refuse.clear();
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(s.host.calls.slice(-3)).toEqual(["PUT 2", `create ${DRAFT} null`, "PUT 1"]);
    expect(s.state()).toMatchObject({ count: 1, status: { state: "stored" } });
  });

  test("a draft that was sent before its first photo was stored hands the photo to its successor", async () => {
    const s = scene();
    s.host.refuse.set("PUT 1", { status: 410, body: { error: "DRAFT_GONE" } });
    s.capture.open();
    await s.press();
    s.host.refuse.clear();
    s.draft.target = { draftId: "draft-next", sessionId: "odysseus-ithaca" };
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(s.host.calls).toEqual([
      "create draft-harbour null",
      "PUT 1",
      "create draft-next odysseus-ithaca",
      "PUT 1",
    ]);
    expect(s.state().status).toEqual({ state: "stored" });
  });

  test("the draft hears the newest state of the set when two answers arrive in the wrong order", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    const second = gate();
    s.host.hold.set("PUT 2", second);
    await s.press(2);
    const heard = s.draft.answers.length;
    expect(s.draft.answers.at(-1)).toEqual({ count: 2, moved: false });
    second.open();
    await turn();
    expect(s.draft.answers.slice(heard)).toEqual([{ count: 3, moved: false }]);
  });

  test.each(["sent", "held"] as const)(
    "photos a message went without, as another page had it %s, become the next message's set",
    async (out) => {
      const s = scene();
      s.capture.open();
      await s.press(2);
      const third = gate();
      s.host.hold.set("PUT 3", third);
      await s.press();
      s.host.out = out;
      s.draft.target = { draftId: "draft-next", sessionId: "odysseus-ithaca" };
      await s.press();
      expect(s.host.calls.at(-1), "photo 3 may have been in time").toBe("PUT 4");
      third.open();
      await turn();
      s.capture.close();
      await turn();
      expect(s.host.calls.slice(4)).toEqual([
        "PUT 4",
        "create draft-next odysseus-ithaca",
        "PUT 1",
        "PUT 2",
        "finish",
      ]);
      expect(s.draft.sent).toEqual([SET_ID]);
      expect(s.draft.gone).toEqual([]);
      expect(s.state()).toMatchObject({ count: 2, failures: [], status: { state: "stored" } });
      expect(liveUrls()).toBe(0);
    },
  );

  test("a photo taken for a finished set that was sent meanwhile starts the next one", async () => {
    const host = createHost({ stored: 3, finished: true });
    // The number of a deleted photo is free again in the next set.
    host.drop(1);
    const s = scene({ host, found: true });
    await turn();
    s.capture.open();
    s.host.out = "sent";
    await s.press();
    await turn();
    expect(s.host.calls).toEqual(["list", "reopen", `create ${DRAFT} null`, "PUT 1"]);
    expect(s.state()).toMatchObject({ count: 1, failures: [], status: { state: "stored" } });
  });

  test("a photo another device added just before the message was sent does not hold up the next set", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    const third = gate();
    s.host.hold.set("PUT 3", third);
    s.connect(false);
    await s.press(2);
    s.host.stored.set(5, { key: "another phone", takenAt: null });
    s.host.lastNumber = 5;
    s.connect(true);
    await turn();
    s.host.out = "sent";
    third.open();
    await turn();
    expect(s.host.calls.slice(-2)).toEqual([`create ${DRAFT} null`, "PUT 1"]);
    expect(s.state()).toMatchObject({ count: 1, status: { state: "stored" } });
  });

  test("a list of the set that was sent, answered late, puts none of its photos in the next one", async () => {
    const host = createHost({ stored: 3 });
    const list = gate();
    const old = await host.api.list(SET_ID);
    host.api.list = async () => {
      await list.wait;
      return old;
    };
    const s = scene({ host, found: true });
    s.capture.open();
    s.host.out = "sent";
    await s.press();
    await turn();
    expect(s.draft.sent).toEqual([SET_ID]);
    list.open();
    await turn();
    expect(s.state()).toMatchObject({ count: 1, status: { state: "stored" } });
  });

  test("a set the host does not keep any more leaves its photos not stored", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", {
      status: 409,
      body: { error: "PHOTO_SET_CLOSED", reason: "removed" },
    });
    await s.press();
    expect(s.draft.gone).toEqual([SET_ID]);
    expect(s.state().failures).toEqual([{ number: 2, reason: "not-stored" }]);
  });
});

describe("deleting", () => {
  test("a photo deleted while it uploads is deleted on the host once it arrived", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    const upload = gate();
    s.host.hold.set("PUT 2", upload);
    await s.press();
    s.capture.remove(2);
    await turn();
    expect(s.state()).toMatchObject({ count: 1, status: { state: "stored" }, send: "waiting" });
    expect(s.host.calls).not.toContain("DELETE 2");
    upload.open();
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1]);
    expect([...s.host.deleted]).toEqual([2]);
  });

  test.each([
    { status: 507, body: { error: "ATTACHMENT_CAPACITY" } },
    { status: 503 },
    { status: 413, body: { error: "PHOTO_SET_FULL" } },
  ])(
    "a photo deleted while it uploads is gone when the host refuses it with $status, and the rest is finished",
    async (refusal) => {
      const s = scene();
      s.capture.open();
      await s.press();
      const upload = gate();
      s.host.hold.set("PUT 2", upload);
      s.host.refuse.set("PUT 2", refusal);
      await s.press();
      s.capture.remove(2);
      s.capture.close();
      upload.open();
      await turn();
      expect(s.host.calls.slice(-2)).toEqual(["PUT 2", "finish"]);
      expect(s.state()).toMatchObject({ count: 1, send: "ready" });
      expect(liveUrls()).toBe(0);
    },
  );

  test("a deleted photo the host may have is asked for until that is known, then deleted there", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.lose.set("PUT 2", 502);
    await s.press();
    s.host.refuse.set("PUT 2", { status: 503 });
    s.capture.remove(2);
    s.capture.close();
    for (const pause of [1_000, 2_000, 4_000, 8_000, 16_000]) {
      vi.advanceTimersByTime(pause);
      await turn();
    }
    expect(s.state()).toMatchObject({ count: 1, send: "waiting" });
    s.host.refuse.clear();
    vi.advanceTimersByTime(30_000);
    await turn();
    expect(s.host.calls.slice(-3)).toEqual(["PUT 2", "DELETE 2", "finish"]);
    expect([...s.host.deleted]).toEqual([2]);
    expect(s.state()).toMatchObject({ count: 1, send: "ready" });
  });

  test("a deleted photo the host turns out to have no room for is gone", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.refuse.set("PUT 2", { status: 502 });
    await s.press();
    s.capture.remove(2);
    s.capture.close();
    s.host.refuse.set("PUT 2", { status: 507, body: { error: "ATTACHMENT_CAPACITY" } });
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(s.host.calls.slice(-3)).toEqual(["PUT 2", "PUT 2", "finish"]);
    expect(s.state()).toMatchObject({ count: 1, send: "ready" });
  });

  test("a photo the host may have is deleted there as well, after Retry too", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.host.lose.set("PUT 2", 502);
    await s.press();
    s.host.refuse.set("PUT 2", { status: 503 });
    for (const pause of [1_000, 2_000, 4_000]) {
      vi.advanceTimersByTime(pause);
      await turn();
    }
    expect(s.state().failures).toEqual([{ number: 2, reason: "not-uploaded" }]);
    s.host.refuse.clear();
    s.connect(false);
    s.capture.retry(2);
    s.capture.remove(2);
    s.connect(true);
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1]);
    expect(s.state()).toMatchObject({ count: 1, status: { state: "stored" } });
  });

  test("a photo deleted before it was sent never reaches the host", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.connect(false);
    await s.press(2);
    s.capture.remove(2);
    s.connect(true);
    await turn();
    expect(s.host.calls.filter((call) => call.endsWith(" 2"))).toEqual([]);
    expect([...s.host.stored.keys()]).toEqual([1, 3]);
  });

  for (const { answer, lost } of [
    { answer: "arrives late", lost: false },
    { answer: "never arrives", lost: true },
  ])
    test(`a photo another device deleted goes with its picture when the answer to its upload ${answer}`, async () => {
      const s = scene();
      s.capture.open();
      await s.press();
      const upload = gate();
      s.host.late.set("PUT 2", upload);
      if (lost) s.host.lose.set("PUT 2", 0);
      await s.press();
      s.host.drop(2);
      s.capture.seen(s.host.file());
      await turn();
      expect(s.host.calls, "the page knows before its upload is answered").toContain("list");
      upload.open();
      await turn();
      vi.advanceTimersByTime(1_000);
      await turn();
      expect(s.state()).toMatchObject({ count: 1, status: { state: "stored" } });
      expect(s.state().photos.map((p) => p.number)).toEqual([1]);
      expect([...s.host.stored.keys()]).toEqual([1]);
      expect(liveUrls()).toBe(0);
    });

  test("a photo that is only here stays when another device deleted its own photo with that number", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.connect(false);
    await s.press();
    s.host.stored.set(2, { key: "another phone", takenAt: null });
    s.host.lastNumber = 2;
    s.host.drop(2);
    const upload = gate();
    s.host.hold.set("PUT 2", upload);
    s.connect(true);
    s.capture.seen(s.host.file());
    await turn();
    upload.open();
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1, 3]);
    expect(s.state()).toMatchObject({ count: 2, last: { number: 3 }, status: { state: "stored" } });
    expect(liveUrls()).toBe(0);
  });

  test("a photo another device has with the number of one that was deleted on its way here is shown", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    const upload = gate();
    s.host.hold.set("PUT 2", upload);
    await s.press();
    s.host.stored.set(2, { key: "another phone", takenAt: null });
    s.host.lastNumber = 2;
    s.capture.remove(2);
    s.capture.seen(s.host.file());
    await turn();
    expect(s.state().count, "it may be the photo that was deleted here").toBe(1);
    upload.open();
    await turn();
    expect(s.state()).toMatchObject({ count: 2, status: { state: "stored" } });
    expect(s.state().photos.map((p) => p.number)).toEqual([1, 2]);
    expect(liveUrls()).toBe(0);
  });

  test("a deletion for the set that was sent does not end the next one when its answer comes late", async () => {
    const s = scene({ host: createHost({ stored: 3 }), found: true });
    await turn();
    const deletion = gate();
    s.host.hold.set("DELETE 3", deletion);
    s.capture.open();
    s.capture.remove(3);
    // Another device deletes the same photo, and the page hears of it first.
    s.host.drop(3);
    s.capture.seen(s.host.file());
    await turn();
    s.host.out = "sent";
    await s.press();
    await turn();
    deletion.open();
    await turn();
    expect(s.draft.sent).toEqual([SET_ID]);
    expect(s.draft.gone).toEqual([]);
    expect(s.state()).toMatchObject({ count: 1, failures: [], status: { state: "stored" } });
    expect([...s.host.stored.keys()]).toEqual([1]);
  });

  test("a removed set leaves the draft only after its first upload was answered", async () => {
    const s = scene();
    s.host.lose.set("PUT 1", 0);
    s.capture.open();
    await s.press();
    s.capture.close();
    void s.capture.discard();
    await turn();
    expect(s.draft.left).toEqual([]);
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(s.draft.left).toEqual([SET_ID]);
    expect(liveUrls()).toBe(0);
  });

  test.each(["open", "finished"])(
    "discarding the first upload leaves another page's %s set alone (#6846)",
    async (state) => {
      const s = scene();
      const first = gate();
      s.host.hold.set("PUT 1", first);
      s.capture.open();
      await s.press();
      s.capture.close();
      const removed = s.capture.discard();
      s.host.stored.set(1, { key: "other", takenAt: null });
      s.host.lastNumber = 1;
      s.host.finished = state === "finished";
      first.open();
      await removed;
      expect(s.draft.left, "KEEP_THE_OTHER_PAGES_SET").toEqual([]);
      expect(s.draft.answers).toEqual([]);
      expect(s.host.calls).toEqual([`create ${DRAFT} null`, "PUT 1"]);
      expect(s.state().photos).toEqual([]);
      expect(liveUrls()).toBe(0);
    },
  );

  test("a set removed while it is reopened leaves the draft at once", async () => {
    const s = scene({ host: createHost({ stored: 5, finished: true }), found: true });
    await turn();
    s.host.hold.set("reopen", gate());
    s.capture.open();
    await s.press();
    void s.capture.discard();
    expect(s.draft.left).toEqual([SET_ID]);
  });

  test("a late Finish stays out of a discarded draft while reopen is outstanding", async () => {
    const s = scene({ host: createHost({ stored: 2 }), found: true });
    await turn();
    const finish = gate();
    s.host.late.set("finish", finish);
    s.capture.prepare();
    await turn();
    // The host finished. The page hears it through the list before Finish answers.
    expect(s.host.finished).toBe(true);
    s.capture.open();
    s.capture.seen(s.host.file());
    await turn();
    const reopen = gate();
    s.host.hold.set("reopen", reopen);
    await s.press();
    expect(s.host.calls).toEqual(["list", "finish", "list", "reopen"]);
    const heard = s.draft.answers.length;
    const removed = s.capture.discard();
    finish.open();
    await turn();
    expect(s.draft.answers.slice(heard), "NO_RETURN_FROM_A_LATE_FINISH").toEqual([]);
    reopen.open();
    await removed;
    expect(s.draft.answers.slice(heard)).toEqual([{ moved: true, count: 2 }]);
  });
});

describe("a set found in the draft", () => {
  test("joining a set appends only the new shots, in order, even after a lost reply (#6846)", async () => {
    const host = createHost({ stored: 3, finished: true });
    host.drop(2);
    const s = scene({ host });
    s.connect(false);
    s.capture.open();
    await s.press(2);
    host.lose.set("PUT 4", 0);
    s.connect(true);
    await turn();
    const key = host.stored.get(4)?.key;
    expect(puts(host), "APPEND_AFTER_THE_LAST_NUMBER").toEqual(["PUT 4", "PUT 5"]);
    expect(key).toBeTruthy();
    vi.advanceTimersByTime(1_000);
    await turn();
    s.capture.close();
    await turn();
    expect(puts(host)).toEqual(["PUT 4", "PUT 5", "PUT 4"]);
    expect(host.stored.get(4)?.key).toBe(key);
    expect(host.copies).toEqual([["4: shot 1", "5: shot 2"]]);
    expect(s.state().photos.map((p) => p.number)).toEqual([1, 3, 4, 5]);
    expect(s.state().added, "COUNT_ONLY_NEW_SHOTS").toBe(2);
    expect(s.state()).toMatchObject({ count: 4, send: "ready" });
  });

  test("twelve stored photos stay unfinished until the camera continues at number 13 and Finish", async () => {
    const s = scene({ host: createHost({ stored: 12 }), found: true });
    await turn();
    expect(s.state()).toMatchObject({ count: 12, status: { state: "stored" }, preparing: false });
    expect(s.host.calls).toEqual(["list"]);

    s.capture.open();
    await s.press();
    expect(s.host.stored.has(13)).toBe(true);
    s.capture.close();
    await turn();
    expect(s.host.finished).toBe(true);
    expect(s.state()).toMatchObject({ count: 13, added: 1, send: "ready" });
    expect(s.host.copies, "only of the photo this page took").toEqual([["13: shot 1"]]);
  });

  test("a set that was finished and gets another photo has the copies of all of them", async () => {
    const s = scene();
    s.capture.open();
    await s.press(5);
    s.capture.close();
    await turn();
    s.capture.open();
    await s.press();
    s.capture.close();
    await turn();
    const copies = range(1, 6).map((n) => `${n}: shot ${n}`);
    expect(s.host.copies).toEqual([copies.slice(0, 5), copies]);
  });

  test("pressing Send finishes it without the camera", async () => {
    const s = scene({ host: createHost({ stored: 12 }), found: true });
    await turn();
    s.capture.prepare();
    await turn();
    expect(s.host.calls).toEqual(["list", "finish"]);
    expect(s.state().send).toBe("ready");
  });

  test("a photo that another device deletes while this page reads it back does not end the set", async () => {
    const s = scene({ host: createHost({ stored: 6 }), found: true });
    await turn();
    s.host.refuse.set("finish", { status: 404, body: { error: "PHOTO_NOT_FOUND", number: 2 } });
    s.capture.prepare();
    s.host.drop(2);
    await turn();
    expect(s.draft.gone).toEqual([]);
    expect(s.state()).toMatchObject({ count: 6, send: "waiting" });
    s.host.refuse.clear();
    vi.advanceTimersByTime(1_000);
    await turn();
    expect(s.host.calls).toEqual(["list", "finish", "finish", "list"]);
    expect(s.state().photos.map((p) => p.number)).toEqual([1, 3, 4, 5, 6]);
    expect(s.state().send).toBe("ready");
  });

  test("a set the host no longer has when it is finished is gone from the message", async () => {
    const s = scene({ host: createHost({ stored: 6 }), found: true });
    await turn();
    s.host.refuse.set("finish", { status: 404, body: { error: "ATTACHMENT_NOT_FOUND" } });
    s.capture.prepare();
    await turn();
    expect(s.host.calls).toEqual(["list", "finish"]);
    expect(s.draft.gone).toEqual([s.host.setId]);
  });

  test("a finished set is opened again for another photo, with the draft held, and finished again", async () => {
    const s = scene({ host: createHost({ stored: 5, finished: true }), found: true });
    await turn();
    expect(s.state().send).toBe("ready");
    s.capture.open();
    await s.press();
    s.capture.close();
    await turn();
    expect(s.host.calls).toEqual(["list", "reopen", "PUT 6", "finish"]);
    expect(s.draft.answers.filter((a) => a.moved)).toEqual([{ count: 5, moved: true }]);
  });

  test.each([
    ["with all its numbers", 293, []],
    ["with a deleted number", 294, [7]],
  ])(
    "a set %s is as large as it is while its photos can't be listed, and the shutter stops at the limit",
    async (_name, stored, deleted) => {
      const host = createHost({ stored });
      for (const number of deleted) host.drop(number);
      host.hold.set("list", gate());
      const s = scene({ host, found: true });
      await turn();
      expect(s.state()).toMatchObject({ count: 293, bytes: 293 * PHOTO });
      s.capture.open();
      expect((await s.press(9)).filter(Boolean), "150 MB are 300 photos").toHaveLength(6);
      expect(s.state().full).toBe(true);
    },
  );

  test("a finished set that is being opened again cannot be sent, not even without the photo it was opened for", async () => {
    const s = scene({ host: createHost({ stored: 3, finished: true }), found: true });
    await turn();
    expect(s.state().send).toBe("ready");
    const reopen = gate();
    s.host.hold.set("reopen", reopen);
    s.capture.open();
    await s.press();
    s.capture.remove(4);
    s.capture.close();
    expect(s.state()).toMatchObject({ count: 3, send: "waiting" });
    reopen.open();
    await turn();
    expect(s.host.calls).toEqual(["list", "reopen", "finish"]);
    expect(s.state()).toMatchObject({ count: 3, send: "ready" });
  });

  test("a set that left the page while it was opened again is not put back into the draft", async () => {
    const s = scene({ host: createHost({ stored: 3, finished: true }), found: true });
    await turn();
    const heard = s.draft.answers.length;
    const reopen = gate();
    s.host.late.set("reopen", reopen);
    s.capture.open();
    await s.press();
    s.capture.dispose();
    reopen.open();
    await turn();
    expect(s.draft.answers.slice(heard)).toEqual([]);
  });

  test("a deletion ends with the set when its message was sent from another page", async () => {
    const s = scene({ host: createHost({ stored: 3, finished: true }), found: true });
    s.capture.open();
    await turn();
    s.host.out = "sent";
    const reopen = gate();
    s.host.late.set("reopen", reopen);
    s.capture.remove(2);
    await turn();
    // A second one would stay out.
    s.host.hold.set("reopen", gate());
    reopen.open();
    await turn();
    expect(s.host.calls).toEqual(["list", "reopen"]);
    expect(s.draft.gone).toEqual([SET_ID]);
  });

  test("a first photo that finds its new set finished by another device opens it again", async () => {
    const s = scene();
    const first = gate();
    s.host.hold.set("PUT 1", first);
    s.capture.open();
    await s.press();
    s.host.stored.set(1, { key: "other", takenAt: null });
    s.host.lastNumber = 1;
    s.host.finished = true;
    const again = gate();
    s.host.hold.set("PUT 1", again);
    first.open();
    await turn();
    const { draftId } = s.draft.target;
    expect(s.host.calls).toEqual([`create ${draftId} null`, "PUT 1", "reopen", "PUT 1", "list"]);
    again.open();
    s.capture.close();
    await turn();
    expect([...s.host.stored.keys()]).toEqual([1, 2]);
    expect(s.state()).toMatchObject({ count: 2, send: "ready" });
  });

  test("a photo of another device is found where this page gave up a number, also when as many photos are left", async () => {
    const s = scene({ host: createHost({ stored: 3 }), found: true });
    await turn();
    s.connect(false);
    s.capture.open();
    await s.press();
    s.capture.remove(4);
    s.host.drop(1);
    s.host.stored.set(4, { key: "other", takenAt: null });
    s.host.lastNumber = 4;
    s.connect(true);
    await s.press();
    expect(s.state().photos.map((p) => p.number)).toEqual([2, 3, 4, 5]);
    // Once: the next photo is not followed by a list.
    await s.press();
    expect(s.host.calls).toEqual(["list", "PUT 5", "list", "PUT 6"]);
  });

  test("a change of the next message's set is listed while a list of the sent one is still out", async () => {
    const host = createHost({ stored: 1 });
    host.hold.set("list", gate());
    const s = scene({ host, found: true });
    s.capture.open();
    await turn();
    host.hold.delete("list");
    host.out = "sent";
    await s.press();
    expect(s.state().photos.map((p) => p.number)).toEqual([1]);
    host.stored.set(2, { key: "other", takenAt: null });
    host.lastNumber = 2;
    s.capture.seen(host.file());
    await turn();
    expect(s.state().photos.map((p) => p.number)).toEqual([1, 2]);
  });

  test("photos another device added and deleted are listed again, and an unchanged set is not", async () => {
    const host = createHost({ stored: 3 });
    const list = gate();
    host.late.set("list", list);
    const s = scene({ host, found: true });
    await turn();
    // The draft is read while the photos are being listed.
    s.capture.seen(s.host.file());
    list.open();
    await turn();
    s.capture.seen(s.host.file());
    await turn();
    expect(s.host.calls).toEqual(["list"]);

    s.host.stored.delete(2);
    s.host.deleted.add(2);
    s.host.stored.set(4, { key: "another-device", takenAt: null });
    s.host.lastNumber = 4;
    s.capture.seen(s.host.file());
    await turn();
    expect(s.host.calls).toEqual(["list", "list"]);
    expect(s.state().photos.map((p) => p.number)).toEqual([1, 3, 4]);
    s.capture.open();
    await s.press();
    expect([...s.host.stored.keys()]).toEqual([1, 3, 4, 5]);
  });

  // The page hears of it only from the answer to its own call. The draft that follows says the same.
  test.each<[string, string, (s: ReturnType<typeof scene>) => void, number[]]>([
    ["deletes most before one is stored", "PUT 6", (s) => range(1, 4).forEach(s.host.drop), [5, 6]],
    ["deletes one before one is stored", "PUT 6", (s) => s.host.drop(1), range(2, 6)],
    ["deletes one before another is deleted", "DELETE 2", (s) => s.host.drop(3), [1, 4, 5]],
    [
      "deletes one and adds one before another is deleted",
      "DELETE 2",
      (s) => {
        s.host.drop(1);
        s.host.stored.set(6, { key: "another phone", takenAt: null });
        s.host.lastNumber = 6;
      },
      range(3, 6),
    ],
    ["deletes one before the set is finished", "finish", (s) => s.host.drop(5), range(1, 4)],
  ])(
    "the page shows the photos the set has when another device %s",
    async (_, call, change, left) => {
      const s = scene({ host: createHost({ stored: 5 }), found: true });
      await turn();
      const held = gate();
      s.host.hold.set(call, held);
      if (call === "finish") s.capture.prepare();
      else s.capture.open();
      if (call === "PUT 6") await s.press();
      if (call === "DELETE 2") s.capture.remove(2);
      await turn();
      expect(s.host.calls.at(-1)).toBe(call);
      change(s);
      held.open();
      await turn();
      expect(s.state().photos.map((p) => p.number)).toEqual(left);
      expect(s.state()).toMatchObject({ count: left.length, status: { state: "stored" } });
      expect(s.draft.answers.at(-1)?.count, "in the draft").toBe(left.length);
    },
  );

  describe("a list the host answered before a change, and that arrives after it", () => {
    type Scene = ReturnType<typeof scene>;
    const numbers = (s: Scene) => s.state().photos.map((p) => p.number);

    test.each<[string, (s: Scene) => void]>([
      ["this page deleted a photo", (s) => s.capture.remove(2)],
      [
        "this page and another device deleted the same photo",
        (s) => {
          s.host.drop(2);
          s.host.refuse.set("DELETE 2", { status: 404, body: { error: "PHOTO_NOT_FOUND" } });
          s.capture.remove(2);
        },
      ],
      [
        "another device deleted a photo",
        (s) => {
          s.host.drop(2);
          s.capture.seen(s.host.file());
        },
      ],
    ])("brings no photo back: %s", async (_, change) => {
      const host = createHost({ stored: 3 });
      const list = gate();
      host.late.set("list", list);
      const s = scene({ host, found: true });
      // With the camera open nothing finishes the set, which would make the list old as well.
      s.capture.open();
      await turn();
      change(s);
      await turn();
      list.open();
      await turn();
      expect(numbers(s)).toEqual([1, 3]);
      expect(s.state()).toMatchObject({ count: 2, status: { state: "stored" } });
      expect(s.draft.answers.at(-1)?.count, "in the draft").toBe(2);
      expect(s.host.calls.filter((call) => call === "list")).toHaveLength(2);
    });

    test("brings no photo back that another device deleted before its answer came", async () => {
      const s = scene();
      s.capture.open();
      await s.press();
      s.host.lose.set("PUT 2", 0);
      await s.press();
      const upload = gate();
      s.host.hold.set("PUT 2", upload);
      const list = gate();
      s.host.late.set("list", list);
      s.capture.seen(s.host.file());
      vi.advanceTimersByTime(1_000);
      await turn();
      expect(s.host.calls.slice(-2).sort()).toEqual(["PUT 2", "list"]);
      s.host.drop(2);
      upload.open();
      await turn();
      list.open();
      await turn();
      expect(numbers(s)).toEqual([1]);
    });

    test("leaves the draft its newer count", async () => {
      const host = createHost({ stored: 2 });
      const list = gate();
      host.late.set("list", list);
      const s = scene({ host, found: true });
      s.capture.open();
      await s.press();
      expect(s.draft.answers.at(-1)?.count).toBe(3);
      list.open();
      await turn();
      expect(numbers(s)).toEqual([1, 2, 3]);
      expect(s.draft.answers.at(-1)?.count).toBe(3);
    });

    test("hides no photo of another device that took this page's number", async () => {
      const host = createHost({ stored: 1 });
      const list = gate();
      host.late.set("list", list);
      const s = scene({ host, found: true });
      await turn();
      s.host.stored.set(2, { key: "another-device", takenAt: null });
      s.host.lastNumber = 2;
      const third = gate();
      s.host.hold.set("PUT 3", third);
      s.capture.open();
      await s.press();
      list.open();
      await turn();
      expect(numbers(s)).toEqual([1, 2, 3]);
      third.open();
      await turn();
      expect(s.state()).toMatchObject({ count: 3, status: { state: "stored" } });
    });
  });

  test("closing from the review of a photo makes the overview", async () => {
    const s = scene();
    s.capture.open();
    await s.press();
    s.capture.review(true);
    s.capture.close();
    await turn();
    expect(s.state().send).toBe("ready");
  });

  test("the photos the last page lost are named unless the host has them, until the set is opened", async () => {
    const host = createHost({ stored: 13 });
    host.deleted.add(14);
    host.lastNumber = 14;
    const s = scene({ host, found: true, lost: [13, 14, 15] });
    await turn();
    expect(s.state().lost).toEqual([15]);
    s.capture.open();
    expect(s.state().lost).toEqual([]);
  });

  test("a photo the last page lost keeps its number, for a new set as well", async () => {
    const next = async (stored: number, lost: number[]) => {
      const s = scene({ host: createHost({ stored }), found: stored > 0, lost });
      await turn();
      s.capture.open();
      await s.press();
      return s.host.calls.filter((call) => call.startsWith("PUT"));
    };
    expect(await next(12, [13, 14])).toEqual(["PUT 15"]);
    expect(await next(0, [1])).toEqual(["PUT 2"]);
  });

  test("a photo another device has with the number of a lost one is found, also when as many photos are left", async () => {
    const s = scene({ host: createHost({ stored: 3 }), found: true, lost: [4] });
    await turn();
    s.host.drop(1);
    s.host.stored.set(4, { key: "other", takenAt: null });
    s.host.lastNumber = 4;
    s.capture.open();
    await s.press();
    expect(s.state().photos.map((p) => p.number)).toEqual([2, 3, 4, 5]);
  });
});

test("across sixty photos the page holds full-size pictures only of those not stored yet", async () => {
  const s = scene();
  s.capture.open();
  const most: number[] = [];
  for (let n = 1; n <= 60; n++) {
    // Every tenth photo takes its time, so photos wait behind it.
    if (n % 10 === 0) s.host.hold.set(`PUT ${n}`, gate());
    await s.press();
    const waiting = 60 - (60 - n) - s.host.stored.size;
    expect(liveUrls(), `after photo ${n}`).toBe(waiting);
    most.push(waiting);
    if (n % 10 === 5) {
      s.host.hold.get(`PUT ${n - 5}`)?.open();
      await turn();
    }
  }
  expect(Math.max(...most)).toBeLessThanOrEqual(1);
  s.host.hold.get("PUT 60")!.open();
  await turn();
  expect({ stored: s.host.stored.size, urls: liveUrls(), made: created.mock.calls.length }).toEqual(
    {
      stored: 60,
      urls: 0,
      made: 60,
    },
  );
  expect(s.state().photos.every((p) => p.src.startsWith("/photos/"))).toBe(true);
});

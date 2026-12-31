import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import type {
  AttachmentFile,
  Draft,
  DraftSaveRequest,
  PhotoSetResponse,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { DraftApi } from "../src/lib/draft-api.ts";
import { createDraftClient, draftGate } from "../src/lib/draft-client.ts";
import {
  captureOf,
  disposePhotos,
  holdSend,
  photosBusy,
  photoSetOf,
  photosFor,
  photosHold,
  removePhotos,
  showPhotos,
  stopPhotoCameras,
  takePhotos,
  unstoredPhotos,
} from "../src/lib/draft-photos.ts";
import type { PhotoCamera, PhotoCameraState } from "../src/lib/photo-camera.ts";
import { createPhotoCapture, type PhotoCapture } from "../src/lib/photo-capture.ts";
import type { PhotoSetApi } from "../src/lib/photo-set-api.ts";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.ts";
import { draftSnapshots } from "../src/stores/draft-state.ts";
import { photoSetFile } from "./photo-set-fixtures.ts";

// The photos of a draft's message (#6585) with the real stores and the real
// draft client: which draft they belong to, when a save may go out beside
// them, and what Send does while they are on their way. The host in memory
// keeps one revision per draft and refuses a save that names another, as the
// real one does. No key, no network, no camera.

const ITHACA = "odysseus-ithaca";
const AEAEA = "odysseus-aeaea";
const PHOTO = 500_000;
/** `SAVE_DELAY_MS` in draft-client.ts. */
const SAVE_DELAY = 800;
/** The first of `RETRY_MS` there. */
const SAVE_RETRY = 2_000;

const turn = async () => {
  for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

type Gate = { open(): void; wait: Promise<void> };
const gate = (): Gate => {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { open, wait };
};

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, string>,
  ) {
    super(body.error);
  }
}

/** The draft and photo-set routes, for any number of drafts. */
function createHost() {
  interface HostDraft {
    revision: number;
    text: string;
    fileIds: string[];
    set?: { fileId: string; numbers: Set<number>; lastNumber: number; finished: boolean };
    /** Another page sent the message, or removed it: the draft is a tombstone, and its set takes no photo. */
    out?: "sent" | "removed";
  }
  const drafts = new Map<string, HostDraft>();
  const host = {
    drafts,
    /** Every call in order: `save "text"`, `PUT 1`, `finish`. */
    calls: [] as string[],
    conflicts: 0,
    hold: new Map<string, Gate>(),
    refuse: new Map<string, number>(),
    /** Saves the host stores and whose answer never arrives, each once. */
    lose: new Set<string>(),
    /** Photo calls the host carries out, each time a proxy gives up on them (502). */
    slow: new Set<string>(),
  };
  /** The answer each save got, by its idempotency key. */
  const saves = new Map<string, { revision: number; updatedAt: number }>();
  const setOf = (setId: string) => {
    for (const [draftId, d] of drafts)
      if (d.set?.fileId === setId) return { draftId, d, set: d.set };
    throw new Error(`No draft has the set ${setId}.`);
  };
  const answer = (draftId: string): PhotoSetResponse => {
    const d = drafts.get(draftId)!;
    const { fileId, numbers, lastNumber, finished } = d.set!;
    const bytes = numbers.size * PHOTO;
    const file: AttachmentFile = {
      ...photoSetFile(numbers.size, bytes, lastNumber),
      fileId,
      photoSet: { state: finished ? "finished" : "open", count: numbers.size, bytes, lastNumber },
    };
    return {
      file,
      draft: d.fileIds.includes(fileId) ? { draftId, revision: d.revision } : null,
      space: { bytes: 1_000_000_000, bound: "pool" },
    };
  };
  async function call<T>(name: string, route: () => T) {
    host.calls.push(name);
    await host.hold.get(name)?.wait;
    const status = host.refuse.get(name);
    if (status) return { ok: false as const, status, body: {} };
    try {
      const value = route();
      if (host.slow.has(name)) return { ok: false as const, status: 502, body: {} };
      return { ok: true as const, value };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { ok: false as const, status: error.status, body: error.body };
    }
  }
  const draftApi: DraftApi = {
    list: async () => ({ ok: true, value: { drafts: [] } }),
    get: async () => ({ ok: false, status: 404, body: {} }),
    async save(draftId, ifMatch, key, body: DraftSaveRequest) {
      const name = `save ${JSON.stringify(body.text)}`;
      host.calls.push(name);
      await host.hold.get(name)?.wait;
      const status = host.refuse.get(name);
      if (status) return { ok: false, status, body: {} };
      const before = saves.get(key);
      if (before) return { ok: true, value: before };
      const d = drafts.get(draftId) ?? { revision: 0, text: "", fileIds: [] };
      if (d.revision !== ifMatch) {
        host.conflicts++;
        return { ok: false, status: 409, body: {} };
      }
      drafts.set(draftId, {
        ...d,
        revision: ++d.revision,
        text: body.text,
        fileIds: body.fileIds ?? [],
      });
      const value = { revision: d.revision, updatedAt: 1_000 + d.revision };
      saves.set(key, value);
      if (host.lose.delete(name)) return { ok: false, status: 0, body: {} };
      return { ok: true, value };
    },
    upload: async () => ({ ok: true, value: { attachmentId: "att-1" } }),
    async remove(draftId) {
      const d = drafts.get(draftId);
      if (d) d.out = "removed";
      return { ok: true, value: null };
    },
    bind: async () => ({ ok: true, value: { revision: 1 } }),
  };
  const photoApi = {
    create: (draftId) =>
      call("create", () => {
        const d: HostDraft = drafts.get(draftId) ?? { revision: 0, text: "", fileIds: [] };
        if (d.out) throw new Refusal(410, { error: "DRAFT_GONE" });
        if (!d.set || !d.fileIds.includes(d.set.fileId))
          d.set = {
            fileId: crypto.randomUUID(),
            numbers: new Set(),
            lastNumber: 0,
            finished: false,
          };
        drafts.set(draftId, d);
        return answer(draftId);
      }),
    put: (setId, number) =>
      call(`PUT ${number}`, () => {
        const { draftId, d, set } = setOf(setId);
        if (d.out) throw new Refusal(409, { error: "PHOTO_SET_CLOSED", reason: d.out });
        if (!d.fileIds.includes(setId)) {
          d.fileIds = [...d.fileIds, setId];
          d.revision++;
        }
        set.numbers.add(number);
        set.lastNumber = Math.max(set.lastNumber, number);
        return answer(draftId);
      }),
    remove: (setId, number) =>
      call(`DELETE ${number}`, () => {
        const { draftId, set } = setOf(setId);
        set.numbers.delete(number);
        return answer(draftId);
      }),
    reopen: (setId) =>
      call("reopen", () => {
        const { draftId, d, set } = setOf(setId);
        set.finished = false;
        d.revision++;
        return answer(draftId);
      }),
    list: (setId) =>
      call("list", () => {
        const { draftId, set } = setOf(setId);
        const photos = [...set.numbers].map((number) => ({
          number,
          name: "",
          bytes: PHOTO,
          sha256: "",
          width: 1,
          height: 1,
          capturedAt: null,
        }));
        return { ...answer(draftId), photos, deleted: [], sheets: [] };
      }),
  } as PhotoSetApi;
  const finish = (setId: string) =>
    call("finish", () => {
      const { draftId, set } = setOf(setId);
      set.finished = true;
      return answer(draftId);
    });
  return Object.assign(host, { draftApi, photoApi, finish });
}

const roots: BrainUiRoot[] = [];
const clients: { dispose(): void }[] = [];
let created: ReturnType<typeof spyOn>;
let revoked: ReturnType<typeof spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  created = spyOn(URL, "createObjectURL");
  revoked = spyOn(URL, "revokeObjectURL");
});
afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  for (const root of roots.splice(0)) root.dispose();
  created.mockRestore();
  revoked.mockRestore();
  vi.useRealTimers();
});
const livePictures = () => created.mock.calls.length - revoked.mock.calls.length;

function scene() {
  const host = createHost();
  const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  roots.push(root);
  const client = createDraftClient(root, { send: () => true, api: host.draftApi });
  clients.push(client);
  client.hello({
    type: "server_hello",
    protocolRev: 5,
    capabilities: { sessionDrafts: true, chatRequestAck: true, composerFiles: true },
    attachmentLimits: {
      maxFiles: 10,
      maxFileBytes: 25_000_000,
      maxTotalBytes: 50_000_000,
      poolBytes: 1_073_741_824,
      maxPhotoSetBytes: 150_000_000,
    },
  } as Extract<ServerMessage, { type: "server_hello" }>);
  root.stores.connection.setState({ wsStatus: "connected" });
  const { drafts } = root.stores;
  /** The camera of each draft, as the capture screen would run it. */
  const cameras = new Map<string | null, () => PhotoCameraState>();
  /** Photos taken now are processed when `open` is called, and that fails. */
  let spoiling: Gate | null = null;
  /** What `captureFor` does, but for the camera, the picture processing and the calls. */
  const capture = (sessionId: string | null, draftId = drafts.getState().idFor(sessionId)) =>
    captureOf(root, draftId, sessionId, (entry, link) => {
      let state: PhotoCameraState = "off";
      cameras.set(sessionId, () => state);
      return createPhotoCapture({
        api: host.photoApi,
        camera: ({ changed }): PhotoCamera => {
          const become = (next: PhotoCameraState) => {
            state = next;
            changed();
          };
          return {
            get state() {
              return state;
            },
            torch: undefined,
            start: () => become("ready"),
            stop: (as = "off") => become(as),
            setTorch() {},
            show() {},
            take: async () => new Blob(["full size"]),
          };
        },
        reduce: async () => {
          const spoiled = spoiling;
          await spoiled?.wait;
          if (spoiled) throw new Error("This photo came out black.");
          return {
            blob: new Blob(["reduced"]),
            width: 4,
            height: 3,
            bytes: PHOTO,
            capturedAt: null,
          };
        },
        thumb: async () => "data:thumb",
        finish: host.finish,
        draft: {
          ...link,
          alone: (run) => draftGate(root)(entry.draftId, entry.sessionId, run),
          answered: (answer, moved) =>
            drafts.getState().photoSetAnswered(entry.draftId, entry.sessionId, answer, moved),
          deleted: (id) => drafts.getState().hostGone(id),
        },
        link: {
          online: () => root.stores.connection.getState().wsStatus === "connected",
          subscribe: (changed) => root.stores.connection.subscribe(changed),
        },
        photoUrl: (setId, number) => `/photos/${setId}/${number}`,
        maxBytes: 150_000_000,
        set: photoSetOf(drafts.getState().drafts[drafts.getState().resolveId(draftId)]),
      });
    });
  return {
    host,
    root,
    drafts,
    capture,
    camera: (sessionId: string) => cameras.get(sessionId)!(),
    /** The next photos can't be processed. That shows when the answer is opened. */
    spoil: () => (spoiling = gate()),
    id: (sessionId: string | null) =>
      drafts.getState().resolveId(drafts.getState().idFor(sessionId)),
    draft: (sessionId: string | null) =>
      drafts.getState().drafts[drafts.getState().resolveId(drafts.getState().idFor(sessionId))],
    type: (sessionId: string | null, text: string) =>
      drafts.getState().edit(drafts.getState().idFor(sessionId), sessionId, { text }),
    /** Opens the camera and takes `count` photos. */
    async photograph(sessionId: string | null, count: number) {
      takePhotos(root, drafts.getState().idFor(sessionId), sessionId);
      const set = capture(sessionId);
      for (let i = 0; i < count; i++) {
        set.shutter();
        await turn();
      }
      return set;
    },
    /** Another page sends the message of this chat, or removes it. */
    elsewhere(sessionId: string | null, out: "sent" | "removed") {
      const id = drafts.getState().resolveId(drafts.getState().idFor(sessionId));
      host.drafts.get(id)!.out = out;
      /** The host's list of drafts arrives without it. */
      return () => drafts.getState().hostGone(id);
    },
    async typingPause() {
      vi.advanceTimersByTime(SAVE_DELAY);
      await turn();
    },
  };
}
type Scene = ReturnType<typeof scene>;

/** Presses Send, as the composer does for a message with photos that are not ready. */
function send(s: Scene, sessionId: string | null, effort?: "high") {
  const outcome = { sent: [] as string[], refused: [] as string[] };
  holdSend(s.root, s.id(sessionId), sessionId, {
    choices: { at: 0, source: "typed", ...(effort ? { thinkingLevel: effort } : {}) },
    sent: ({ text }) => outcome.sent.push(text),
    refused: (sentence) => outcome.refused.push(sentence),
  });
  return outcome;
}

describe("saves beside photos", () => {
  test("the text is saved before the first photo joins the message, and the next save waits for that photo's answer", async () => {
    const s = scene();
    const first = gate();
    s.host.hold.set("PUT 1", first);
    s.type(ITHACA, "List every label");
    await s.photograph(ITHACA, 1);
    expect(s.host.calls).toEqual(['save "List every label"', "create", "PUT 1"]);

    s.type(ITHACA, "List every label with its pier.");
    await s.typingPause();
    expect(s.host.calls, "no save while the photo moves the draft").toHaveLength(3);
    first.open();
    await turn();
    vi.advanceTimersByTime(0);
    await turn();

    expect(s.host.calls.slice(3)).toEqual(['save "List every label with its pier."']);
    const { fileId } = photoSetOf(s.draft(ITHACA))!;
    expect(s.host.drafts.get(s.id(ITHACA))).toMatchObject({
      revision: 3,
      text: "List every label with its pier.",
      fileIds: [fileId],
    });
    expect(s.host.conflicts).toBe(0);
  });

  test("a photo waits for a save that is still out", async () => {
    const s = scene();
    const save = gate();
    s.host.hold.set('save "List every label"', save);
    s.type(ITHACA, "List every label");
    await s.typingPause();
    await s.photograph(ITHACA, 1);
    expect(s.host.calls).toEqual(['save "List every label"']);
    save.open();
    await turn();
    expect(s.host.calls.slice(1)).toEqual(["create", "PUT 1"]);
    expect(s.host.conflicts).toBe(0);
  });

  test("the first photo waits until a save without an answer is known to be stored", async () => {
    const s = scene();
    s.host.lose.add('save "List every label"');
    s.type(ITHACA, "List every label");
    await s.photograph(ITHACA, 1);
    // A change elsewhere in the page asks the waiting photo to look again.
    s.type(AEAEA, "Which jars are cracked?");
    await turn();
    expect(s.host.calls, "the host may have that save").toEqual(['save "List every label"']);

    vi.advanceTimersByTime(SAVE_RETRY);
    await turn();
    expect(s.host.calls.filter((call) => !call.includes("jars"))).toEqual([
      'save "List every label"',
      'save "List every label"',
      "create",
      "PUT 1",
    ]);
    s.type(ITHACA, "List every label with its pier.");
    await s.typingPause();
    expect(s.host.conflicts).toBe(0);
    expect(s.host.drafts.get(s.id(ITHACA))).toMatchObject({
      revision: 3,
      text: "List every label with its pier.",
      fileIds: [photoSetOf(s.draft(ITHACA))!.fileId],
    });
  });

  test("a save waits until a first photo that no answer came for is known to be stored", async () => {
    const s = scene();
    s.host.slow.add("PUT 1");
    await s.photograph(ITHACA, 1);
    s.type(ITHACA, "List every label");
    for (let pause = 1_000; pause <= 16_000; pause *= 2) {
      vi.advanceTimersByTime(pause);
      await turn();
    }
    expect(s.host.calls, "the draft may have moved on").toEqual([
      "create",
      ...Array.from({ length: 6 }, () => "PUT 1"),
    ]);
    s.host.slow.clear();
    vi.advanceTimersByTime(30_000);
    await turn();
    await s.typingPause();
    expect(s.host.calls.at(-1)).toBe('save "List every label"');
    expect(s.host.conflicts).toBe(0);
    expect(s.host.drafts.get(s.id(ITHACA))).toMatchObject({
      revision: 2,
      text: "List every label",
    });
  });

  test("opening finished photos again waits for such a save as well", async () => {
    const s = scene();
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    await turn();
    s.host.lose.add('save "List every label"');
    s.type(ITHACA, "List every label");
    await s.photograph(ITHACA, 1);
    expect(s.host.calls.slice(-2)).toEqual(["finish", 'save "List every label"']);
    vi.advanceTimersByTime(SAVE_RETRY);
    await turn();
    expect(s.host.calls.slice(-3)).toEqual(['save "List every label"', "reopen", "PUT 2"]);
    s.type(ITHACA, "List every label with its pier.");
    await s.typingPause();
    expect(s.host.conflicts).toBe(0);
    expect(s.host.drafts.get(s.id(ITHACA))!.text).toBe("List every label with its pier.");
  });

  test("a save whose answer was lost still holds photos back when its retry is refused", async () => {
    const s = scene();
    const save = 'save "List every label"';
    s.host.lose.add(save);
    s.type(ITHACA, "List every label");
    await s.typingPause();
    s.host.refuse.set(save, 503);
    await s.photograph(ITHACA, 1);
    expect(s.host.calls, "the host may have stored the first one").toEqual([save, save]);
    s.host.refuse.clear();
    vi.advanceTimersByTime(2 * SAVE_RETRY);
    await turn();
    expect(s.host.calls.slice(2)).toEqual([save, "create", "PUT 1"]);
    s.type(ITHACA, "List every label with its pier.");
    await s.typingPause();
    expect(s.host.conflicts).toBe(0);
    expect(s.host.drafts.get(s.id(ITHACA))!.text).toBe("List every label with its pier.");
    // Its answers all came since: a refusal on its own holds nothing back.
    s.host.refuse.set('save "List every label."', 503);
    s.type(ITHACA, "List every label.");
    let ran = false;
    void draftGate(s.root)(s.id(ITHACA), ITHACA, async () => void (ran = true));
    await turn();
    expect(ran).toBe(true);
  });

  test.each([413, 503])("a save the host refuses with %d holds no photo back", async (status) => {
    const s = scene();
    s.host.refuse.set('save "List every label"', status);
    s.type(ITHACA, "List every label");
    await s.photograph(ITHACA, 1);
    expect(s.host.calls).toEqual(['save "List every label"', "create", "PUT 1"]);
  });

  test("a photo stops waiting for a save that is not tried again", async () => {
    const s = scene();
    s.host.refuse.set('save "List every label"', 502);
    s.type(ITHACA, "List every label");
    await s.photograph(ITHACA, 1);
    expect(s.host.calls, "a proxy that gave up proves nothing").toEqual([
      'save "List every label"',
    ]);
    // Another device changed the draft: the owner chooses first.
    s.drafts.getState().conflictWith(s.id(ITHACA), { revision: 7 } as Draft, true);
    await turn();
    expect(s.host.calls.slice(1)).toEqual(["create", "PUT 1"]);
  });

  test("calls that wait for the same save move the draft one after another", async () => {
    const s = scene();
    const save = gate();
    s.host.hold.set('save "List every label"', save);
    s.type(ITHACA, "List every label");
    await s.typingPause();
    const steps: string[] = [];
    const call = (name: string) =>
      draftGate(s.root)(s.id(ITHACA), ITHACA, async () => {
        steps.push(`${name} starts`);
        await turn();
        steps.push(`${name} ends`);
      });
    const both = Promise.all([call("first"), call("second")]);
    save.open();
    await both;
    expect(steps).toEqual(["first starts", "first ends", "second starts", "second ends"]);
  });

  test("photos of a message without text make its draft, and text typed later is saved on it", async () => {
    const s = scene();
    await s.photograph(ITHACA, 2);
    expect(s.draft(ITHACA)!.host, "the host has everything there is").toMatchObject({
      revision: 1,
      edit: s.draft(ITHACA)!.edit,
    });
    s.type(ITHACA, "Which jars are cracked?");
    await s.typingPause();
    expect(s.host.calls).toEqual(["create", "PUT 1", "PUT 2", 'save "Which jars are cracked?"']);
    expect(s.host.conflicts).toBe(0);
  });

  test("photos taken in one chat stay out of another chat's message", async () => {
    const s = scene();
    await s.photograph(ITHACA, 2);
    const aeaea = await s.photograph(AEAEA, 1);
    s.capture(ITHACA).shutter();
    await turn();
    expect(photoSetOf(s.draft(ITHACA))!.photoSet!.count).toBe(3);
    expect(photoSetOf(s.draft(AEAEA))!.photoSet!.count).toBe(1);
    expect(aeaea.state().photos.map((p) => p.number)).toEqual([1]);
  });
});

describe("Send while photos are on their way", () => {
  test("it goes out once the last photo is stored and the overview is made, with the text of that moment", async () => {
    const s = scene();
    const last = gate();
    s.host.hold.set("PUT 3", last);
    s.type(ITHACA, "List every label");
    const photos = await s.photograph(ITHACA, 3);
    photos.close();
    await turn();
    expect(photosHold(s.root, s.id(ITHACA))).toEqual({ blocking: false, pending: true });
    const outcome = send(s, ITHACA, "high");
    s.type(ITHACA, "List every label with its pier.");
    await turn();
    expect(outcome.sent, "a photo is not stored yet").toEqual([]);

    last.open();
    await turn();
    expect(outcome).toEqual({ sent: ["List every label with its pier."], refused: [] });
    const [snapshot] = draftSnapshots(s.draft(ITHACA)!);
    expect(snapshot!.message).toMatchObject({ sessionId: ITHACA, thinkingLevel: "high" });
    expect(snapshot!.files.map(({ file }) => file!.photoSet)).toEqual([
      { state: "finished", count: 3, bytes: 1_500_000, lastNumber: 3 },
    ]);
    expect(s.draft(ITHACA), "the message left the composer").toMatchObject({ text: "", files: [] });
    expect(photosFor(s.root, s.id(ITHACA)), "and its photos with it").toBeUndefined();
  });

  test("it is refused, and the message stays, when a photo cannot be stored", async () => {
    const s = scene();
    s.host.refuse.set("PUT 2", 400);
    s.type(ITHACA, "List every label");
    const second = gate();
    s.host.hold.set("PUT 2", second);
    const photos = await s.photograph(ITHACA, 2);
    photos.close();
    const outcome = send(s, ITHACA);
    second.open();
    await turn();
    expect(outcome).toEqual({
      sent: [],
      refused: [
        "Your draft is kept. Retry or delete the photos that weren't stored before sending.",
      ],
    });
    expect(s.draft(ITHACA)!.text).toBe("List every label");
    expect(photosFor(s.root, s.id(ITHACA))!.summary).toMatchObject({ count: 2, held: false });
  });

  test.each<[string, (s: Scene, photos: PhotoCapture) => void]>([
    ["from the attach menu", (s) => takePhotos(s.root, s.id(ITHACA), ITHACA)],
    ["from the photos' own screens", (_, photos) => photos.open()],
  ])("it does not go out any more once the camera is opened again %s", async (_from, reopen) => {
    const s = scene();
    const last = gate();
    s.host.hold.set("PUT 1", last);
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    const outcome = send(s, ITHACA);
    reopen(s, photos);
    photos.close();
    last.open();
    await turn();
    expect(outcome).toEqual({ sent: [], refused: [] });
    expect(photosHold(s.root, s.id(ITHACA)), "it can be sent now").toEqual({
      blocking: false,
      pending: false,
    });
  });

  test.each<[string, number]>([
    ["its only photo", 0],
    ["the last of three photos", 2],
  ])(
    "it is refused when %s can't be processed, and may go without it then",
    async (_which, stored) => {
      const s = scene();
      s.type(ITHACA, "List every label");
      const photos = await s.photograph(ITHACA, stored);
      const spoiled = s.spoil();
      photos.shutter();
      await turn();
      photos.close();
      const outcome = send(s, ITHACA);
      await turn();
      expect(outcome, "a photo is still processed").toEqual({ sent: [], refused: [] });

      spoiled.open();
      await turn();
      expect(outcome).toEqual({
        sent: [],
        refused: ["Your draft is kept. A photo didn't work. Take it again, or send without it."],
      });
      expect(s.draft(ITHACA)!.text).toBe("List every label");
      const { summary, capture } = photosFor(s.root, s.id(ITHACA))!;
      expect(summary).toMatchObject({ count: stored, held: false });
      expect(capture!.state().failures).toEqual([{ number: stored + 1, reason: "not-processed" }]);
      expect(photosHold(s.root, s.id(ITHACA)), "it can be sent now").toEqual({
        blocking: false,
        pending: false,
      });
    },
  );

  test("it waits for the connection", async () => {
    const s = scene();
    const overview = gate();
    s.host.hold.set("finish", overview);
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    const outcome = send(s, ITHACA);
    s.root.stores.connection.setState({ wsStatus: "disconnected" });
    overview.open();
    await turn();
    expect(outcome.sent).toEqual([]);
    s.root.stores.connection.setState({ wsStatus: "connected" });
    await turn();
    expect(outcome.sent).toEqual([""]);
  });

  test("it waits for the first frame of a new connection, and takes the text of that moment (#6276)", async () => {
    const s = scene();
    const last = gate();
    s.host.hold.set("PUT 2", last);
    s.type(ITHACA, "List every label");
    const photos = await s.photograph(ITHACA, 2);
    photos.close();
    const outcome = send(s, ITHACA);
    s.root.stores.connection.setState({ wsStatus: "disconnected" });
    s.root.stores.connection.setState({ wsStatus: "connected", awaitingFirstFrame: true });
    last.open();
    await turn();
    expect(outcome, "the host has not said what it can do").toEqual({ sent: [], refused: [] });
    expect(photosFor(s.root, s.id(ITHACA))!.summary, "the photos are ready").toMatchObject({
      waiting: 0,
      send: "ready",
      held: true,
    });
    expect(draftSnapshots(s.draft(ITHACA)!)).toEqual([]);
    s.type(ITHACA, "List every label with its pier.");
    await turn();
    expect(outcome.sent).toEqual([]);

    s.root.stores.connection.setState({ awaitingFirstFrame: false });
    await turn();
    expect(outcome).toEqual({ sent: ["List every label with its pier."], refused: [] });
    const [snapshot] = draftSnapshots(s.draft(ITHACA)!);
    expect(snapshot!.files.map(({ file }) => file!.photoSet!.count)).toEqual([2]);
  });
});

describe("when the photos leave the message", () => {
  test("the only photo is named when it can't be processed after Finish, until its message has told that", async () => {
    const s = scene();
    const spoiled = s.spoil();
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    spoiled.open();
    await turn();
    expect(photosFor(s.root, s.id(ITHACA))!.capture!.state()).toMatchObject({
      count: 0,
      failures: [{ number: 1, reason: "not-processed" }],
    });
    expect(photosBusy(s.root), "nothing of it is left to lose").toBe(false);
    removePhotos(s.root, s.id(ITHACA));
    await turn();
    expect(photosFor(s.root, s.id(ITHACA))).toBeUndefined();
    expect(s.host.calls, "the host never heard of it").toEqual([]);
  });

  test("deleting the only photo takes the set out of the message, and the next photo starts a new one", async () => {
    const s = scene();
    s.type(ITHACA, "List every label");
    const photos = await s.photograph(ITHACA, 1);
    const before = photoSetOf(s.draft(ITHACA))!.fileId;
    photos.remove(1);
    photos.close();
    await turn();
    expect(photoSetOf(s.draft(ITHACA))).toBeUndefined();
    expect(photosFor(s.root, s.id(ITHACA))).toBeUndefined();

    await s.photograph(ITHACA, 1);
    const after = photoSetOf(s.draft(ITHACA))!;
    expect(after.fileId).not.toBe(before);
    expect(after.photoSet!.count).toBe(1);
    expect(s.host.conflicts).toBe(0);
  });

  test("removed photos do not come back with the answer of an upload that was still out", async () => {
    const s = scene();
    const second = gate();
    s.host.hold.set("PUT 2", second);
    await s.photograph(ITHACA, 2);
    removePhotos(s.root, s.id(ITHACA));
    expect(photoSetOf(s.draft(ITHACA))).toBeUndefined();
    second.open();
    await turn();
    expect(photoSetOf(s.draft(ITHACA))).toBeUndefined();
    expect(livePictures()).toBe(0);
  });

  test("a late list stays out of the draft but the reopen revision still takes effect", async () => {
    const s = scene();
    s.type(ITHACA, "List every label");
    const photos = await s.photograph(ITHACA, 2);
    photos.close();
    await turn();
    expect(photoSetOf(s.draft(ITHACA))!.photoSet?.state).toBe("finished");
    disposePhotos(s.root);
    const list = gate();
    const reopen = gate();
    s.host.hold.set("list", list);
    s.host.hold.set("reopen", reopen);
    const more = await s.photograph(ITHACA, 1);
    more.close();
    await turn();
    expect(s.host.calls.slice(-2)).toEqual(["list", "reopen"]);
    const id = s.id(ITHACA);
    const revision = s.host.drafts.get(id)!.revision;
    removePhotos(s.root, id);
    expect(photoSetOf(s.draft(ITHACA))).toBeUndefined();
    list.open();
    await turn();
    expect(photoSetOf(s.draft(ITHACA)), "NO_RETURN_FROM_A_LATE_LIST").toBeUndefined();
    s.type(ITHACA, "Which jar is cracked?");
    reopen.open();
    await turn();
    await s.typingPause();
    expect(s.host.conflicts).toBe(0);
    expect(s.host.drafts.get(id)).toMatchObject({
      fileIds: [],
      text: "Which jar is cracked?",
      revision: revision + 2,
    });
  });

  test("a late create cannot claim another page's set after removal", async () => {
    const s = scene();
    s.type(ITHACA, "List every label");
    await s.typingPause();
    const create = gate();
    s.host.hold.set("create", create);
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    expect(s.host.calls.at(-1)).toBe("create");
    const id = s.id(ITHACA);
    removePhotos(s.root, id);
    const remote = s.host.drafts.get(id)!;
    const fileId = crypto.randomUUID();
    remote.set = { fileId, numbers: new Set([1]), lastNumber: 1, finished: true };
    remote.fileIds = [fileId];
    remote.revision++;
    const shown: string[] = [];
    const stop = s.drafts.subscribe(() => {
      const file = photoSetOf(s.draft(ITHACA));
      if (file) shown.push(file.fileId);
    });
    create.open();
    await turn();
    stop();
    await s.typingPause();
    expect(shown, "NO_PREVIEW_FROM_A_LATE_CREATE").toEqual([]);
    expect(s.host.calls).toEqual(['save "List every label"', "create"]);
    expect(s.host.drafts.get(id)?.fileIds).toEqual([fileId]);
    expect(s.host.conflicts).toBe(0);
  });

  test("a set the message no longer lists is let go of", async () => {
    const s = scene();
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    await turn();
    s.drafts.getState().edit(s.id(ITHACA), ITHACA, { files: [] });
    expect(photosFor(s.root, s.id(ITHACA))).toBeUndefined();
  });
});

describe("when another page sends or removes the message", () => {
  /** One photo is stored with the text; the second one's upload has no answer yet. */
  async function halfStored(sessionId: string | null) {
    const s = scene();
    s.type(sessionId, "List every label");
    await s.typingPause();
    const photos = await s.photograph(sessionId, 1);
    const second = gate();
    s.host.hold.set("PUT 2", second);
    photos.shutter();
    await turn();
    photos.close();
    const outcome = send(s, sessionId);
    await turn();
    return { s, photos, second, outcome, set: photoSetOf(s.draft(sessionId))!.fileId };
  }

  test.each([
    ["A chat", "known", "before", ITHACA],
    ["A chat", "known", "after", ITHACA],
    ["A chat", "known", "only from", ITHACA],
    ["A new chat", "known", "before", null],
    ["A new chat", "known", "after", null],
    ["A new chat", "known", "only from", null],
  ] as const)(
    "%s: the photos its message went without are in the next one (%s %s the upload's answer)",
    async (_chat, _known, news, sessionId) => {
      const { s, second, outcome, set } = await halfStored(sessionId);
      const listed = s.elsewhere(sessionId, "sent");
      if (news === "before") listed();
      second.open();
      await turn();
      if (news === "after") listed();
      vi.advanceTimersByTime(1_000);
      await turn();

      const next = photoSetOf(s.draft(sessionId))!;
      expect(next.fileId).not.toBe(set);
      expect(next.photoSet).toMatchObject({ state: "finished", count: 1, lastNumber: 1 });
      expect(s.draft(sessionId)!.text, "the text went out with the other photos").toBe("");
      expect(photosFor(s.root, s.id(sessionId))!.summary).toMatchObject({ count: 1, waiting: 0 });
      expect(outcome, "Send was for the message that is out").toEqual({ sent: [], refused: [] });
      expect(s.host.conflicts).toBe(0);
      expect(livePictures()).toBe(0);
    },
  );

  test.each([
    ["A chat", ITHACA],
    ["A new chat", null],
  ])(
    "%s: photos taken after its text was saved and cleared again are stored in a new draft",
    async (_chat, sessionId) => {
      const s = scene();
      s.type(sessionId, "List every label");
      await s.typingPause();
      const cleared = s.id(sessionId);
      s.type(sessionId, "");
      await s.typingPause();
      expect(s.host.drafts.get(cleared), "the host keeps the id as a tombstone").toMatchObject({
        out: "removed",
      });
      const set = await s.photograph(sessionId, 2);
      vi.advanceTimersByTime(1_000);
      await turn();
      expect(set.state()).toMatchObject({ count: 2, failures: [], status: { state: "stored" } });
      expect(s.id(sessionId)).not.toBe(cleared);
      expect(photoSetOf(s.draft(sessionId))?.photoSet!.count).toBe(2);
    },
  );

  test("photos of a removed message go, the one on its way as well", async () => {
    const { s, second } = await halfStored(ITHACA);
    s.elsewhere(ITHACA, "removed")();
    second.open();
    await turn();
    expect(photosFor(s.root, s.id(ITHACA))).toBeUndefined();
    expect(photoSetOf(s.draft(ITHACA))).toBeUndefined();
    expect(livePictures()).toBe(0);
  });

  test.each([
    ["sent", 1],
    ["removed", undefined],
  ] as const)(
    "a photo the host refused before is asked for again once the message is %s",
    async (out, count) => {
      const s = scene();
      const photos = await s.photograph(ITHACA, 1);
      s.host.refuse.set("PUT 2", 507);
      photos.shutter();
      await turn();
      photos.close();
      expect(photos.state().failures).toEqual([{ number: 2, reason: "host-full" }]);
      s.host.refuse.clear();
      s.elsewhere(ITHACA, out)();
      await turn();
      expect(photosFor(s.root, s.id(ITHACA))?.summary.count).toBe(count);
      expect(photoSetOf(s.draft(ITHACA))?.photoSet!.count).toBe(count);
    },
  );
});

describe("photos that only this page has", () => {
  test("they are named with the draft they are for, until the host has them", async () => {
    const s = scene();
    const second = gate();
    s.host.hold.set("PUT 2", second);
    await s.photograph(ITHACA, 3);
    expect(unstoredPhotos(s.root)).toEqual([
      { draftId: s.id(ITHACA), sessionId: ITHACA, numbers: [2] },
    ]);
    second.open();
    await turn();
    expect(unstoredPhotos(s.root)).toEqual([]);
  });

  test("a new version waits for them, and for the camera to be closed", async () => {
    const s = scene();
    showPhotos(s.root, s.id(ITHACA), ITHACA);
    expect(photosBusy(s.root)).toBe(false);
    const first = gate();
    s.host.hold.set("PUT 1", first);
    const photos = await s.photograph(ITHACA, 1);
    photos.close();
    expect(photosBusy(s.root), "a photo is not stored").toBe(true);
    first.open();
    await turn();
    expect(photosBusy(s.root)).toBe(false);
    photos.open();
    expect(photosBusy(s.root), "the camera is open").toBe(true);
  });

  test("leaving the page asks first only while one is there", async () => {
    const had = Object.getOwnPropertyDescriptor(globalThis, "window");
    const page = new EventTarget();
    Object.defineProperty(globalThis, "window", { value: page, configurable: true });
    try {
      const s = scene();
      const asks = () => !page.dispatchEvent(new Event("beforeunload", { cancelable: true }));
      const first = gate();
      s.host.hold.set("PUT 1", first);
      await s.photograph(ITHACA, 1);
      expect(asks()).toBe(true);
      first.open();
      await turn();
      expect(asks()).toBe(false);
    } finally {
      if (had) Object.defineProperty(globalThis, "window", had);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

test("the sign-out warning counts the photos that only this page has", async () => {
  const s = scene();
  const second = gate();
  s.host.hold.set("PUT 2", second);
  await s.photograph(ITHACA, 2);
  expect(await s.root.localWorkFlow.loss()).toMatchObject({ photos: 1 });
  second.open();
  await turn();
  expect(await s.root.localWorkFlow.loss()).toMatchObject({ photos: 0 });
});

test("an ended sign-in stops every camera, and the lock lets go of every picture", async () => {
  const s = scene();
  s.host.hold.set("PUT 1", gate());
  await s.photograph(ITHACA, 1);
  await s.photograph(AEAEA, 1);
  expect([s.camera(ITHACA), s.camera(AEAEA)]).toEqual(["ready", "ready"]);
  stopPhotoCameras(s.root);
  expect([s.camera(ITHACA), s.camera(AEAEA)]).toEqual(["stopped", "stopped"]);
  expect(livePictures()).toBe(2);
  disposePhotos(s.root);
  expect(livePictures()).toBe(0);
  expect(photosFor(s.root, s.id(ITHACA))).toBeUndefined();
});

test("a camera that waits for its code does not start after an ended sign-in", () => {
  const s = scene();
  takePhotos(s.root, s.id(ITHACA), ITHACA);
  stopPhotoCameras(s.root);
  expect(s.capture(ITHACA).state()).toMatchObject({ open: false, camera: "off" });
});

test("removal releases the preview and the lock aborts the pending first upload", async () => {
  const s = scene();
  const put = spyOn(s.host.photoApi, "put");
  s.host.hold.set("PUT 1", gate());
  await s.photograph(ITHACA, 1);
  const signal = put.mock.calls[0]![3];
  expect(livePictures()).toBe(1);
  removePhotos(s.root, s.id(ITHACA));
  await turn();
  expect(livePictures()).toBe(0);
  expect(signal.aborted, "the host may have it, so it is asked first").toBe(false);
  disposePhotos(s.root);
  expect(signal.aborted).toBe(true);
  expect(livePictures()).toBe(0);
});

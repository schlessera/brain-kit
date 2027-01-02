import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AttachmentFile, PhotoSetPhoto } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until.js";
import {
  holdSend,
  photosBusy,
  photosFor,
  photosHold,
  removePhotos,
  takePhotos,
  unstoredCount,
  unstoredPhotos,
} from "../src/lib/draft-photos.ts";
import type { PhotoCamera } from "../src/lib/photo-camera.ts";
import { captureFor } from "../src/lib/photo-capture-root.ts";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.ts";
import { SESSION, snapshotHost } from "./snapshot-host.ts";

// Photos on their way belong to the login that took them and to their chat
// (#3231, #6585): with another login, or once the chat is deleted, no call for
// them goes out and no view has them. The real stores, draft client and photo
// calls against a host in memory; only the camera and the picture processing
// are replaced. Odysseus fixtures only.

class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  constructor() {
    FixtureSocket.last = this;
  }
  send() {}
  close() {
    // As a browser does: a closed socket closes once.
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
}

const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
/** What a Send reads of the page, and what the photo link listens to. */
const PAGE = ["window", "document"] as const;
const pageDescriptors = PAGE.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
const roots: BrainUiRoot[] = [];
beforeEach(() => {
  const page = Object.assign(new EventTarget(), {
    innerWidth: 390,
    innerHeight: 844,
    matchMedia: () => ({ matches: false }),
  });
  Object.defineProperty(globalThis, "window", { value: page, configurable: true });
  const document = Object.assign(new EventTarget(), { querySelector: () => null });
  Object.defineProperty(globalThis, "document", { value: document, configurable: true });
});
afterEach(() => {
  try {
    for (const r of roots.splice(0)) r.dispose();
  } finally {
    Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
    for (const [i, name] of PAGE.entries()) {
      const had = pageDescriptors[i];
      if (had) Object.defineProperty(globalThis, name, had);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const ACCOUNTS: Record<string, string> = {
  odysseus: "account-ithaca",
  "odysseus-again": "account-ithaca",
  penelope: "account-weaver",
};
const PHOTO = 500_000;

/** One account's drafts, and the photo sets of them. */
function accountHost() {
  const host = snapshotHost();
  const sets = new Map<string, { draftId: string; photos: PhotoSetPhoto[]; keys: Set<string> }>();
  const fileOf = (id: string) => host.files.get(id)!;
  const answer = (id: string) => {
    const { draftId, photos } = sets.get(id)!;
    const { photoSet, ...file } = fileOf(id);
    const next = { ...photoSet!, count: photos.length, bytes: photos.length * PHOTO };
    next.lastNumber = Math.max(0, ...photos.map((p) => p.number));
    const { draftId: _l, ...shown } = { ...file, photoSet: next };
    host.files.set(id, { ...file, photoSet: next } as typeof file);
    const row = host.rows.get(draftId);
    const listed = row?.files?.some((f) => f.fileId === id);
    if (listed) row!.files = row!.files!.map((f) => (f.fileId === id ? shown : f));
    return {
      file: shown,
      draft: listed ? { draftId, revision: row!.revision } : null,
      space: { bytes: 1_000_000_000, bound: "pool" },
    };
  };
  function photoCall(path: string, init: RequestInit): Response | undefined {
    const created = /\/drafts\/([^/]+)\/photo-set$/.exec(path);
    if (created) {
      const draftId = created[1]!;
      if (host.rows.get(draftId)?.deleted)
        return Response.json({ error: "DRAFT_DELETED", message: "" }, { status: 410 });
      const empty = [...sets].find(([, set]) => set.draftId === draftId && !set.photos.length);
      if (empty) return Response.json(answer(empty[0]));
      const fileId = `00000000-0000-4000-8000-${String(sets.size + 900).padStart(12, "0")}`;
      host.files.set(fileId, {
        fileId,
        name: "Photo set",
        path: `.brain-ui/attachments/${fileId}`,
        mediaType: "image/jpeg",
        bytes: 1,
        sha256: "6".repeat(64),
        kind: "photo-set",
        reader: "none",
        photoSet: { state: "open", count: 0, bytes: 0, lastNumber: 0 },
        draftId,
      } as AttachmentFile & { draftId: string });
      sets.set(fileId, { draftId, photos: [], keys: new Set() });
      return Response.json(answer(fileId));
    }
    const call = /\/attachments\/([^/]+)\/(photos|finish|reopen)(?:\/(\d+))?$/.exec(path);
    const set = call && sets.get(call[1]!);
    if (!call) return undefined;
    if (!set) return Response.json({ error: "ATTACHMENT_NOT_FOUND", message: "" }, { status: 404 });
    const id = call[1]!;
    if (call[2] === "finish") fileOf(id).photoSet!.state = "finished";
    if (call[2] === "photos" && init.method === "PUT") {
      const number = Number(call[3]);
      const key = new Headers(init.headers).get("idempotency-key")!;
      const photo: PhotoSetPhoto = {
        number,
        name: `photo-${number}.jpg`,
        bytes: PHOTO,
        sha256: "7".repeat(64),
        width: 4,
        height: 3,
        capturedAt: null,
      };
      if (!set.keys.has(key)) set.photos.push(photo);
      set.keys.add(key);
      const row = host.rows.get(set.draftId);
      if (!row?.files?.some((f) => f.fileId === id))
        host.rows.set(set.draftId, {
          sessionId: null,
          text: "",
          attachments: [],
          ...row,
          draftId: set.draftId,
          revision: (row?.revision ?? 0) + 1,
          updatedAt: 1,
          files: [...(row?.files ?? []), fileOf(id)],
        } as Parameters<typeof host.rows.set>[1]);
      return Response.json({ ...answer(id), photo });
    }
    if (call[2] === "photos" && !init.method)
      return Response.json({ ...answer(id), photos: set.photos, deleted: [], sheets: [] });
    return Response.json(answer(id));
  }
  return { ...host, sets, photoCall };
}

function boot({ chatDeletion = true } = {}) {
  const hosts = new Map<string, ReturnType<typeof accountHost>>();
  const hostOf = (account: string) => {
    let host = hosts.get(account);
    if (!host) hosts.set(account, (host = accountHost()));
    return host;
  };
  let cookie = "odysseus";
  let asked = 0;
  /** Every photo call, with the login it carried. */
  const calls: { cookie: string; call: string; key: string | null }[] = [];
  /** The host carries a photo out, and its answer waits. */
  const held = new Map<string, Promise<void>>();
  let sessions = [SESSION];
  let listing: Promise<void> | null = null;
  const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const { pathname } = new URL(url, "http://localhost");
    const as = cookie;
    // A page that asks without a pause gets no answer, so that its test ends.
    if (++asked > 500) return new Promise(() => {});
    if (pathname === "/api/vpn-check")
      return Response.json({ vpn: true, accountKey: ACCOUNTS[as] });
    if (pathname.startsWith("/api/sessions")) {
      await listing;
      const own = ACCOUNTS[as] === "account-ithaca" ? sessions : [];
      const id = pathname.split("/")[3];
      if (id && !own.includes(id))
        return Response.json({ error: "SESSION_NOT_FOUND", message: "" }, { status: 404 });
      return Response.json(
        id ? { id, messages: [{}] } : { sessions: own.map((session) => ({ id: session })) },
      );
    }
    const host = hostOf(ACCOUNTS[as]!);
    const name = `${init.method ?? "GET"} ${pathname.replace(/^.*\/(photo-set|photos|finish|reopen)/, "$1")}`;
    const answer = host.photoCall(pathname, init);
    if (!answer) return host.request(url, init);
    calls.push({ cookie: as, call: name, key: new Headers(init.headers).get("idempotency-key") });
    await held.get(name);
    return answer;
  };
  globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
  const ui = createBrainUiRoot({
    storage: null,
    request,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(ui);
  ui.stores.connection.getState().setVpnStatus("connected", ACCOUNTS.odysseus!);
  const drafts = () => ui.stores.drafts.getState();
  const hello = (principalKey: string) => ({
    type: "server_hello",
    protocolRev: 5,
    principalKey,
    capabilities: {
      sessionDrafts: true,
      chatRequestAck: true,
      composerFiles: true,
      sessionRecovery: true,
      ...(chatDeletion ? { chatDeletion: true } : {}),
    },
    attachmentLimits: {
      maxFiles: 10,
      maxFileBytes: 25_000_000,
      maxTotalBytes: 50_000_000,
      poolBytes: 1_073_741_824,
      maxPhotoSetBytes: 150_000_000,
    },
    sessionDraftLimits: {
      maxTextBytes: 65_536,
      maxDraftBytes: 8_388_608,
      maxDrafts: 100,
      maxTotalBytes: 268_435_456,
      maxOutgoingSnapshots: 10,
    },
  });
  const camera = { running: false };
  return {
    ui,
    calls,
    camera,
    drafts,
    host: hostOf(ACCOUNTS.odysseus!),
    other: () => hosts.get(ACCOUNTS.penelope!),
    puts: () => calls.filter((c) => c.call.startsWith("PUT")),
    keep: (kept: string[]) => (sessions = kept),
    /** The host is slow to say which chats there are. */
    holdChats() {
      let open!: () => void;
      listing = new Promise<void>((resolve) => (open = resolve));
      return () => {
        listing = null;
        open();
      };
    },
    /** The next answer of this call waits until the returned function is called. */
    holdCall(name: string) {
      let open!: () => void;
      held.set(name, new Promise<void>((resolve) => (open = resolve)));
      return () => {
        held.delete(name);
        open();
      };
    },
    /** Another tab signs in: the browser holds that cookie, and this page has not heard of it. */
    signInElsewhere: (as: string) => (cookie = as),
    dropSocket: () => FixtureSocket.last!.close(),
    async signIn(as: string) {
      cookie = as;
      const old = FixtureSocket.last;
      old?.close();
      if (old) ui.connection.reconnectNow();
      else ui.connection.connect();
      await until(() => FixtureSocket.last !== old, "a new socket");
      const socket = FixtureSocket.last!;
      socket.readyState = 1;
      socket.onopen?.();
      socket.onmessage?.({ data: JSON.stringify(hello(as)) } as MessageEvent);
      await settle();
    },
    /** Photos of the phone's own camera app join the message, with the camera screen open. */
    async photograph(sessionId: string | null, count: number) {
      const id = drafts().idFor(sessionId);
      takePhotos(ui, id, sessionId);
      const capture = captureFor(ui, id, sessionId, {
        camera: ({ changed }): PhotoCamera => ({
          get state() {
            return camera.running ? "ready" : "off";
          },
          torch: undefined,
          start() {
            camera.running = true;
            changed();
          },
          stop() {
            camera.running = false;
            changed();
          },
          setTorch() {},
          show() {},
          take: async () => new Blob(["full size"]),
        }),
        reduce: async () => ({
          blob: new Blob(["reduced"]),
          width: 4,
          height: 3,
          bytes: PHOTO,
          capturedAt: null,
        }),
        thumb: async () => "data:thumb",
      });
      capture.add(Array.from({ length: count }, () => new Blob(["full size"])));
      await settle();
      return capture;
    },
    /** Send is pressed while the photos are on their way. */
    send(sessionId: string | null) {
      const outcome = { sent: [] as string[], refused: [] as string[] };
      holdSend(ui, drafts().idFor(sessionId), sessionId, {
        choices: { at: 0, source: "typed" },
        sent: ({ text }) => outcome.sent.push(text),
        refused: (sentence) => outcome.refused.push(sentence),
      });
      return outcome;
    },
  };
}
type Page = ReturnType<typeof boot>;
beforeEach(() => {
  FixtureSocket.last = undefined;
});

const foreign = (page: Page) => page.calls.filter((c) => c.cookie === "penelope");
const setOf = (page: Page) => [...page.host.sets.values()][0]!;
const numbers = (page: Page) => setOf(page).photos.map((p) => p.number);

describe("photos on their way when the login changes", () => {
  for (const [kind, sessionId, chatDeletion] of [
    ["a new chat", null, true],
    ["a chat, on a host without chat deletion", SESSION, false],
  ] as const) {
    test(`${kind}: another login neither sends nor shows them, and their own finishes them`, async () => {
      const page = boot({ chatDeletion });
      await page.signIn("odysseus");
      const answer = page.holdCall("PUT photos/1");
      const id = page.drafts().idFor(sessionId);
      page.drafts().edit(id, sessionId, { text: "List every label." });
      (await page.photograph(sessionId, 3)).close();
      expect(page.puts()).toHaveLength(1);
      const outcome = page.send(sessionId);
      const [first] = page.puts();
      await page.signIn("penelope");
      // The answer of a photo sent before the login changed comes now.
      answer();
      await settle();
      expect(foreign(page)).toEqual([]);
      expect(photosFor(page.ui, id)).toBeUndefined();
      expect(unstoredPhotos(page.ui), "no photo is named to another login").toEqual([]);
      expect(unstoredCount(page.ui), "a sign-out still warns of them").toBeGreaterThan(0);
      expect(page.drafts().drafts[id], "and no draft is made for that answer").toBeUndefined();
      expect(photosBusy(page.ui), "a new version still waits for them").toBe(true);
      expect(outcome).toEqual({ sent: [], refused: [] });
      expect(page.other()?.sets.size ?? 0).toBe(0);

      await page.signIn("odysseus");
      await until(() => outcome.sent.length > 0, "the message with its photos");
      expect(outcome).toEqual({ sent: ["List every label."], refused: [] });
      expect(numbers(page).sort()).toEqual([1, 2, 3]);
      const again = page.puts().filter((c) => c.call === first!.call);
      expect(new Set(again.map((c) => c.key))).toEqual(new Set([first!.key]));
      expect(new Set(page.puts().map((c) => c.key)).size, "each photo has one key").toBe(3);
      expect(foreign(page)).toEqual([]);
      expect(photosBusy(page.ui)).toBe(false);
    });
  }

  test("an answer that came meanwhile is the draft's own change, not another device's", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const id = page.drafts().idFor(null);
    page.drafts().edit(id, null, { text: "List every label." });
    const answer = page.holdCall("PUT photos/1");
    (await page.photograph(null, 1)).close();
    page.drafts().edit(id, null, { text: "List every label with its pier." });
    await page.signIn("penelope");
    answer();
    await settle();
    await page.signIn("odysseus");
    await until(() => page.host.rows.get(id)?.text.endsWith("pier.") === true, "the later words");
    expect(page.drafts().drafts[id]).toMatchObject({
      text: "List every label with its pier.",
      conflict: null,
    });
    expect(numbers(page)).toEqual([1]);
  });

  test("an overview that is being made takes no further step under the other login", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const capture = await page.photograph(SESSION, 1);
    const listed = page.holdCall("GET photos");
    capture.close();
    await until(() => page.calls.some((c) => c.call === "GET photos"), "the overview");
    page.signInElsewhere("penelope");
    page.dropSocket();
    listed();
    await settle();
    expect(foreign(page)).toEqual([]);
    await page.signIn("odysseus");
    await until(() => page.calls.some((c) => c.call === "POST finish"), "the finished set");
    expect(foreign(page)).toEqual([]);
  });

  test("the camera stops, and does not start again by itself", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const capture = await page.photograph(null, 1);
    expect(page.camera.running).toBe(true);
    await page.signIn("penelope");
    expect(page.camera.running).toBe(false);
    await page.signIn("odysseus");
    expect(page.camera.running).toBe(false);
    expect(photosFor(page.ui, page.drafts().idFor(null))?.capture, "but its photos are back").toBe(
      capture,
    );
  });

  test("the same person signed in again: they go on once the account is known", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const answer = page.holdCall("PUT photos/1");
    await page.photograph(null, 2);
    await page.signIn("odysseus-again");
    answer();
    await until(() => setOf(page).photos.length === 2, "both photos");
    await settle();
    expect(numbers(page).sort()).toEqual([1, 2]);
    expect(unstoredPhotos(page.ui)).toEqual([]);
  });

  test("photos removed before it changed are not deleted under the other login", async () => {
    const page = boot();
    await page.signIn("odysseus");
    await page.photograph(null, 1);
    const answer = page.holdCall("PUT photos/2");
    await page.photograph(null, 1);
    removePhotos(page.ui, page.drafts().idFor(null));
    await page.signIn("penelope");
    answer();
    await settle();
    expect(foreign(page)).toEqual([]);
  });

  test("photos removed while their set was opened again do not come back with their login", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const id = page.drafts().idFor(null);
    page.drafts().edit(id, null, { text: "List every label." });
    (await page.photograph(null, 1)).close();
    await until(() => page.calls.some((c) => c.call === "POST finish"), "the finished set");
    await settle();
    expect(page.drafts().drafts[id]?.files).toHaveLength(1);
    const answer = page.holdCall("POST reopen");
    await page.photograph(null, 1);
    expect(page.calls.at(-1)?.call).toBe("POST reopen");
    removePhotos(page.ui, id);
    await page.signIn("penelope");
    answer();
    await settle();
    await page.signIn("odysseus");
    await until(() => page.host.rows.get(id)?.files?.length === 0, "a message without the photos");
    expect(page.drafts().drafts[id]).toMatchObject({ files: [], conflict: null });
    expect(foreign(page)).toEqual([]);
  });

  test("a chat of the next login takes its own photos", async () => {
    const page = boot();
    await page.signIn("odysseus");
    page.holdCall("PUT photos/1");
    await page.photograph(null, 1);
    await page.signIn("penelope");
    const before = page.calls.length;
    const capture = await page.photograph(null, 1);
    expect(capture.state(), "a set of its own").toMatchObject({ count: 1 });
    expect(page.calls.slice(before).every((c) => c.cookie === "penelope")).toBe(true);
    expect(page.other()!.sets.size).toBe(1);
  });
});

describe("photos of a chat that may be deleted", () => {
  test("wait while a new connection asks for the chat, and go on when it is there", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const answer = page.holdCall("PUT photos/1");
    const capture = await page.photograph(SESSION, 2);
    capture.close();
    const outcome = page.send(SESSION);
    const chats = page.holdChats();
    await page.signIn("odysseus");
    const before = page.calls.length;
    answer();
    await settle();
    expect(page.calls.slice(before), "nothing before the chat is known to be there").toEqual([]);
    expect(outcome.sent).toEqual([]);
    chats();
    await until(() => outcome.sent.length > 0, "the message with its photos");
    expect(numbers(page).sort()).toEqual([1, 2]);
  });

  test("go with it: no call, no picture, and the message that waited is not sent", async () => {
    const page = boot();
    await page.signIn("odysseus");
    const answer = page.holdCall("PUT photos/1");
    (await page.photograph(SESSION, 2)).close();
    const outcome = page.send(SESSION);
    page.ui.stores.deletions.retire({ sessionId: SESSION, historyOwnerIds: [] });
    const before = page.calls.length;
    answer();
    await settle();
    expect(page.calls.slice(before)).toEqual([]);
    expect(photosBusy(page.ui)).toBe(false);
    expect(unstoredPhotos(page.ui)).toEqual([]);
    expect(outcome.sent).toEqual([]);
    expect(Object.values(page.drafts().drafts).some((d) => d.sessionId === SESSION)).toBe(false);
  });

  for (const [kind, deleted, edited] of [
    ["nothing of a deleted chat becomes a new message", true, true],
    ["a saved message of a deleted chat goes with its photos", true, false],
    ["the message goes on in a new draft when its chat is there", false, true],
  ] as const)
    test(`whose draft the host deleted: ${kind}`, async () => {
      const page = boot();
      await page.signIn("odysseus");
      const id = page.drafts().idFor(SESSION);
      const words = "List every label.";
      page.drafts().edit(id, SESSION, { text: words });
      await until(() => page.drafts().drafts[id]?.host?.revision === 1, "the saved draft");
      const last = edited ? "List every label with its pier." : words;
      if (edited) page.drafts().edit(id, SESSION, { text: last });
      page.host.rows.get(id)!.deleted = true;
      if (deleted) page.keep([]);
      await page.photograph(SESSION, 1);
      const texts = () => Object.values(page.drafts().drafts).map((d) => d.text);
      if (deleted) {
        await until(() => !photosBusy(page.ui), "the photos gone with the chat");
        await settle();
        expect(texts()).toEqual([]);
        expect(page.host.sets.size).toBe(0);
      } else {
        await until(() => page.host.sets.size > 0 && numbers(page).length === 1, "the photo");
        expect(texts()).toEqual([last]);
        expect(page.drafts().drafts[id]).toBeUndefined();
      }
    });

  test("whose new chat's draft another device put in it: they go, another new chat's stay", async () => {
    const page = boot();
    await page.signIn("odysseus");
    page.holdCall("PUT photos/1");
    const other = page.drafts().fresh;
    await page.photograph(null, 1);
    page.drafts().edit(other, null, { text: "Bury Elpenor." });
    page.drafts().newChat();
    const id = page.drafts().fresh;
    await page.photograph(null, 2);
    page.drafts().edit(id, null, { text: "Will it float?" });
    const { conflictWith } = page.drafts();
    conflictWith(
      id,
      {
        draftId: id,
        sessionId: SESSION,
        text: "Row, do not float.",
        attachments: [],
        files: [],
        revision: 9,
        updatedAt: 1,
      },
      true,
    );
    expect(unstoredPhotos(page.ui).map((p) => p.draftId)).toEqual([other, id]);
    page.ui.stores.deletions.retire({ sessionId: SESSION, historyOwnerIds: [] });
    expect(page.drafts().fresh).not.toBe(id);
    expect(unstoredPhotos(page.ui), "ENDS_WITH_ITS_CHAT").toEqual([
      { draftId: other, sessionId: null, numbers: [1] },
    ]);
  });

  test("deleted while another login was here: they do not come back", async () => {
    const page = boot({ chatDeletion: false });
    await page.signIn("odysseus");
    page.holdCall("PUT photos/1");
    await page.photograph(SESSION, 2);
    await page.signIn("penelope");
    page.ui.stores.deletions.retire({ sessionId: SESSION, historyOwnerIds: [] });
    expect(photosBusy(page.ui), "nothing of them is left to lose").toBe(false);
    const before = page.calls.length;
    await page.signIn("odysseus");
    expect(page.calls.slice(before)).toEqual([]);
    expect(photosHold(page.ui, page.drafts().idFor(SESSION))).toEqual({
      blocking: false,
      pending: false,
    });
  });
});

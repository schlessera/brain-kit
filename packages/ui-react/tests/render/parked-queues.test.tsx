// A new chat's queued tracks and files belong to the login that chose them
// (#3231). After a login change they are in no view and send nothing, but they
// still live in this page only: leaving it asks first, and an update reload
// waits for staged tracks, until their login or its account is back. The real
// root, socket client, draft client and queues against a host in memory; the
// real `beforeunload` listener and `useServiceWorkerUpdates`, whose reload is
// counted through its test hook. Odysseus fixtures only.
import { registerParkedQueuesDom, unregisterParkedQueuesDom } from "./parked-queues-dom.js";
registerParkedQueuesDom();

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { until } from "../../../../tests/helpers/until.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { useServiceWorkerUpdates } from "../../src/index.js";
import { filesFor, uploadingNames } from "../../src/lib/draft-files.js";
import { stagedTrackViews, trackKey, trackRefs, tracksFor } from "../../src/lib/draft-tracks.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

const CHAT = "11111111-1111-4111-8111-111111111111";
/** Each fixture login and the account the host names for it. */
const ACCOUNTS: Record<string, string> = {
  odysseus: "account-ithaca",
  "odysseus-again": "account-ithaca",
  penelope: "account-weaver",
};
const KINDS = ["track", "file"] as const;
type Kind = (typeof KINDS)[number];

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

class FakeWorker extends EventTarget {
  state: ServiceWorkerState = "installing";
  postMessage() {}
}
class FakeWorkers extends EventTarget {
  controller = {} as ServiceWorker;
  readonly worker = new FakeWorker();
  async register() {
    return Object.assign(new EventTarget(), { installing: this.worker });
  }
  /** An update is installed, then takes over the page. */
  takeOver() {
    this.worker.state = "installed";
    this.worker.dispatchEvent(new Event("statechange"));
    this.controller = this.worker as unknown as ServiceWorker;
    this.dispatchEvent(new Event("controllerchange"));
  }
}

const roots: BrainUiRoot[] = [];
let restore: (() => void)[] = [];
/** Replaces a property of a global, with its whole descriptor back afterwards. */
function replace(target: object, name: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
  restore.push(() => {
    if (before) Object.defineProperty(target, name, before);
    else Reflect.deleteProperty(target, name);
  });
}
let workers: FakeWorkers;
beforeEach(() => {
  FixtureSocket.last = undefined;
  workers = new FakeWorkers();
  replace(globalThis, "WebSocket", FixtureSocket);
  replace(navigator, "serviceWorker", workers);
});
afterEach(() => {
  try {
    cleanup();
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    for (const undo of restore.reverse()) undo();
    restore = [];
  }
});
afterAll(unregisterParkedQueuesDom);

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  });

/** What the browser asks the page before a reload, a closed tab or another address. */
const asksToLeave = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

function boot({ chatDeletion = true } = {}) {
  let cookie = "odysseus";
  /** Every upload that reached the host, with the login it carried. */
  const uploads: { cookie: string; name: string }[] = [];
  /** Whether the host says which account is signed in, and how often it was asked. */
  const host = { accounts: true, probes: 0 };
  const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const { pathname } = new URL(url, "http://localhost");
    if (pathname === "/api/vpn-check") {
      host.probes++;
      if (!host.accounts) return new Response(null, { status: 503 });
      return Response.json({ vpn: true, accountKey: ACCOUNTS[cookie] });
    }
    const track = pathname === "/api/track-upload";
    if (track || /^\/api\/drafts\/[^/]+\/files$/.test(pathname)) {
      const name = track
        ? ((init.body as FormData).get("files") as File).name
        : (init.body as File).name;
      uploads.push({ cookie, name });
      // Its answer never comes, unless the page stops asking.
      return new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("stopped"))),
      );
    }
    if (pathname === "/api/sessions") return Response.json({ sessions: [{ id: CHAT }] });
    if (pathname === "/api/drafts") return Response.json({ drafts: [], outgoing: [] });
    return new Promise(() => {});
  };
  const ui = createBrainUiRoot({
    storage: null,
    request,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(ui);
  ui.stores.connection.getState().setVpnStatus("connected", ACCOUNTS.odysseus!);
  let reloads = 0;
  renderHook(() => useServiceWorkerUpdates({ isBusy: false, reload: () => reloads++ }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <BrainUiProvider root={ui}>{children}</BrainUiProvider>
    ),
  });
  const limits = {
    maxFiles: 10,
    maxFileBytes: 25_000_000,
    maxTotalBytes: 50_000_000,
    poolBytes: 1_073_741_824,
  };
  const queue = (kind: Kind, key: string) =>
    kind === "track"
      ? tracksFor(ui, key).uploads
      : filesFor(ui, key, key.startsWith("session:") ? CHAT : null).queue;
  return {
    ui,
    host,
    uploads,
    reloads: () => reloads,
    queue,
    names: (kind: Kind, key: string) => queue(kind, key).files.map((f) => f.name),
    /** Files the person chose in the composer of this view. */
    choose(kind: Kind, key: string, ...names: string[]) {
      const files = names.map((name) => new File([name], name));
      act(() => {
        if (kind === "track") tracksFor(ui, key).uploads.add(files);
        else
          filesFor(ui, key, key.startsWith("session:") ? CHAT : null).queue.add(
            files,
            ui.stores.drafts.getState().idFor(key.startsWith("session:") ? CHAT : null),
            { count: 0, bytes: 0 },
            limits,
          );
      });
    },
    clear(kind: Kind, key: string) {
      for (const file of [...queue(kind, key).files]) act(() => queue(kind, key).remove(file.id));
    },
    /** What any view of the page can tell of these queues. */
    shown: (kind: Kind, key: string) => ({
      listed: kind === "track" ? stagedTrackViews(ui) : uploadingNames(ui),
      refs: trackRefs(ui, key),
    }),
    fresh: () => trackKey(null, ui.stores.drafts.getState().fresh),
    async signIn(as: string) {
      cookie = as;
      const old = FixtureSocket.last;
      await act(async () => {
        old?.close();
        if (old) ui.connection.reconnectNow();
        else ui.connection.connect();
        await until(() => FixtureSocket.last !== old, "a new socket");
        const socket = FixtureSocket.last!;
        socket.readyState = 1;
        socket.onopen?.();
        socket.onmessage?.({
          data: JSON.stringify({
            type: "server_hello",
            protocolRev: 5,
            principalKey: as,
            capabilities: {
              sessionDrafts: true,
              chatRequestAck: true,
              composerFiles: true,
              sessionRecovery: true,
              ...(chatDeletion ? { chatDeletion: true } : {}),
            },
            attachmentLimits: limits,
            sessionDraftLimits: {
              maxTextBytes: 65_536,
              maxDraftBytes: 8_388_608,
              maxDrafts: 100,
              maxTotalBytes: 268_435_456,
              maxOutgoingSnapshots: 10,
            },
          }),
        } as MessageEvent);
      });
      await settle();
    },
  };
}
type Page = ReturnType<typeof boot>;
const nothing = { listed: [], refs: [] };
const isParked = (page: Page) => Object.keys(page.ui.stores.drafts.getState().parked);

for (const kind of KINDS)
  describe(`a queued ${kind} whose login changed`, () => {
    const names = kind === "track" ? ["ithaca.gpx", "pylos.gpx"] : ["oar.pdf", "sail.pdf"];

    test("is asked for until the host says it is the same account, then goes on", async () => {
      const page = boot();
      await page.signIn("odysseus");
      const key = page.fresh();
      page.choose(kind, key, names[0]!);
      await settle();
      expect(page.uploads).toEqual([{ cookie: "odysseus", name: names[0]! }]);
      expect(asksToLeave()).toBe(true);
      page.host.accounts = false;
      await page.signIn("odysseus-again");
      expect(page.host.probes, "the account was asked for, without an answer").toBeGreaterThan(0);
      expect(isParked(page)).toEqual(["odysseus"]);
      act(() => workers.takeOver());
      expect(asksToLeave(), "leaving would lose it").toBe(true);
      if (kind === "track") expect(page.reloads(), "the update waits for it").toBe(0);
      expect(page.shown(kind, key), "no view tells of it").toEqual(nothing);
      expect(page.names(kind, page.fresh()), "the new chat is empty").toEqual([]);
      expect(page.uploads, "nothing goes out before the account is known").toHaveLength(1);
      page.host.accounts = true;
      await act(() => until(() => isParked(page).length === 0, "the next account check", 10_000));
      await settle();
      expect(page.fresh(), "the new chat shows it again").toBe(key);
      expect(page.names(kind, key)).toEqual([names[0]!]);
      expect(page.uploads.slice(1)).toEqual([{ cookie: "odysseus-again", name: names[0]! }]);
      expect(asksToLeave()).toBe(true);
      page.clear(kind, key);
      expect(asksToLeave(), "nothing is left to lose").toBe(false);
      expect(page.reloads(), "one reload").toBe(1);
    });

    test("another account neither gets it nor lets it go", async () => {
      const page = boot();
      await page.signIn("odysseus");
      const key = page.fresh();
      page.choose(kind, key, names[0]!);
      await page.signIn("penelope");
      expect(page.ui.stores.connection.getState().accountKey).toBe(ACCOUNTS.penelope!);
      act(() => workers.takeOver());
      expect(asksToLeave()).toBe(true);
      if (kind === "track") expect(page.reloads()).toBe(0);
      expect(page.shown(kind, key)).toEqual(nothing);
      expect(page.names(kind, page.fresh())).toEqual([]);
      expect(page.uploads.filter((u) => u.cookie !== "odysseus")).toEqual([]);
      await page.signIn("odysseus");
      expect(page.names(kind, key), "its own login has it again").toEqual([names[0]!]);
      expect(page.uploads.map((u) => u.cookie)).toEqual(["odysseus", "odysseus"]);
    });

    test("several queues, one of them empty, are held as one", async () => {
      const page = boot({ chatDeletion: false });
      await page.signIn("odysseus");
      // The empty ones come first and last: each reports its stop and its start by itself.
      page.queue(kind, "draft:d-empty");
      page.choose(kind, page.fresh(), names[0]!);
      page.choose(kind, trackKey(CHAT, ""), names[1]!);
      page.queue(kind, "draft:d-empty-too");
      const key = page.fresh();
      act(() => workers.takeOver());
      const asked: boolean[] = [];
      const listen = () => asked.push(asksToLeave());
      const queues = [key, trackKey(CHAT, ""), "draft:d-empty", "draft:d-empty-too"];
      for (const each of queues)
        (kind === "track" ? tracksFor(page.ui, each) : filesFor(page.ui, each, null)).listeners.add(
          listen,
        );
      await page.signIn("penelope");
      if (kind === "track") expect(page.reloads(), "while they stop").toBe(0);
      expect(asked.length).toBeGreaterThanOrEqual(queues.length);
      await page.signIn("odysseus");
      if (kind === "track") expect(page.reloads(), "while they start").toBe(0);
      expect(new Set(asked), "at no moment could the page be left").toEqual(new Set([true]));
      expect(page.names(kind, key)).toEqual([names[0]!]);
      page.clear(kind, key);
      expect(asksToLeave(), "the other one is still here").toBe(true);
      page.clear(kind, trackKey(CHAT, ""));
      expect(asksToLeave()).toBe(false);
      expect(page.reloads()).toBe(1);
    });

    test("deleting its chat meanwhile ends it for good", async () => {
      const page = boot({ chatDeletion: false });
      await page.signIn("odysseus");
      const key = trackKey(CHAT, "");
      page.choose(kind, key, names[0]!);
      await page.signIn("penelope");
      act(() => workers.takeOver());
      expect(asksToLeave()).toBe(true);
      act(() => page.ui.stores.deletions.retire({ sessionId: CHAT, historyOwnerIds: [] }));
      expect(asksToLeave(), "nothing of it is left to lose").toBe(false);
      expect(page.reloads()).toBe(1);
      const before = page.uploads.length;
      await page.signIn("odysseus");
      expect(page.names(kind, key)).toEqual([]);
      expect(page.uploads).toHaveLength(before);
    });

    for (const where of ["open", "left", "away"] as const)
      test(`ends with a chat that took its new chat's draft: ${where}`, async () => {
        // Only a host that cannot check a chat lets a draft with one wait for its login.
        const page = boot({ chatDeletion: where !== "away" });
        await page.signIn("odysseus");
        const drafts = () => page.ui.stores.drafts.getState();
        const other = drafts().fresh;
        page.choose(kind, trackKey(null, other), names[1]!);
        drafts().edit(other, null, { text: "Bury Elpenor." });
        drafts().newChat();
        const id = drafts().fresh;
        const key = trackKey(null, id);
        page.choose(kind, key, names[0]!);
        drafts().edit(id, null, { text: "Will it float?" });
        act(() =>
          drafts().restore({
            draftId: id,
            sessionId: CHAT,
            text: "Row, do not float.",
            attachments: [],
            files: [],
            revision: 1,
            updatedAt: 1,
          }),
        );
        expect(drafts().drafts[id]!.conflict?.other.sessionId).toBe(CHAT);
        if (where === "left") drafts().newChat();
        if (where === "away") await page.signIn("penelope");
        page.ui.stores.deletions.setState({ closedKey: CHAT, closedView: "unconfirmed" });
        const retire = () =>
          act(() => page.ui.stores.deletions.retire({ sessionId: CHAT, historyOwnerIds: [] }));
        retire();
        expect(page.ui.stores.deletions.getState().closedView, "the reader is still told").toBe(
          "other",
        );
        if (where === "away") await page.signIn("odysseus");
        expect(drafts().drafts[id]).toBeUndefined();
        expect(drafts().fresh, "NO_DEAD_ID").not.toBe(id);
        const before = page.uploads.length;
        expect(page.names(kind, key), "ENDS_WITH_ITS_CHAT").toEqual([]);
        page.clear(kind, trackKey(null, other));
        expect(asksToLeave(), "nothing of it is left to lose").toBe(false);
        // The new chat goes on, and the same news again ends nothing of it.
        const now = trackKey(null, drafts().originOf(drafts().fresh));
        if (where === "open") expect(now, "voice work of this view finds it").toBe(key);
        page.choose(kind, now, names[1]!);
        retire();
        expect(page.names(kind, now), "NEW_WORK_STAYS").toEqual([names[1]!]);
        await settle();
        expect(page.uploads.slice(before).map((u) => u.name)).toEqual([names[1]!]);
        expect(drafts().drafts[other]?.text).toBe("Bury Elpenor.");
      });

    test("joins what the same person chose in that chat meanwhile", async () => {
      const page = boot({ chatDeletion: false });
      await page.signIn("odysseus");
      const key = trackKey(CHAT, "");
      page.choose(kind, key, names[0]!);
      page.host.accounts = false;
      await page.signIn("odysseus-again");
      page.choose(kind, key, names[1]!);
      await settle();
      const open = page.queue(kind, key);
      expect(page.names(kind, key)).toEqual([names[1]!]);
      page.host.accounts = true;
      await act(() => until(() => isParked(page).length === 0, "the next account check", 10_000));
      await settle();
      expect(page.names(kind, key), "both, in the order they were chosen").toEqual(names);
      expect(page.queue(kind, key), "the open composer keeps its queue").toBe(open);
      expect(page.uploads.map((u) => u.name)).toEqual([names[0]!, names[1]!, names[0]!]);
      page.clear(kind, key);
      expect(asksToLeave()).toBe(false);
    });

    test("goes with the page's root", async () => {
      const page = boot();
      await page.signIn("odysseus");
      page.choose(kind, page.fresh(), names[0]!);
      page.host.accounts = false;
      await page.signIn("penelope");
      expect(asksToLeave()).toBe(true);
      act(() => page.ui.dispose());
      expect(asksToLeave()).toBe(false);
    });
  });

test("the sign-out warning of this tab and of another one counts an earlier login's work", async () => {
  // A tab of the account is a lock with its own name; only the name is used here.
  const locks: string[] = [];
  replace(navigator, "locks", {
    request: async (name: string) => void locks.push(name),
    query: async () => ({ held: [], pending: [] }),
  });
  const page = boot();
  await page.signIn("odysseus");
  const { fresh, edit } = page.ui.stores.drafts.getState();
  act(() => edit(fresh, null, { text: "Row past the Sirens." }));
  page.choose("track", trackKey(null, fresh), "ithaca.gpx", "pylos.gpx");
  page.host.accounts = false;
  await page.signIn("odysseus-again");
  expect(isParked(page)).toEqual(["odysseus"]);
  expect(await page.ui.localWorkFlow.loss()).toMatchObject({ drafts: 1, tracks: 2, photos: 0 });

  const prefix = `brain-ui:account-presence:${ACCOUNTS.odysseus!}:`;
  const tab = locks.findLast((name) => name.startsWith(prefix))!.slice(prefix.length);
  const other = new window.BroadcastChannel("brain-ui:local-work-inventory");
  try {
    let answer: { kind: string; work: unknown } | undefined;
    other.onmessage = (event: MessageEvent) => {
      if (event.data.kind === "answer") answer = event.data;
    };
    const ask = { kind: "ask", request: "r-1", account: ACCOUNTS.odysseus!, peers: [tab] };
    other.postMessage(ask);
    await until(() => answer !== undefined, "this tab's answer");
    expect(answer!.work).toEqual({ drafts: [fresh], tracks: 2, photos: 0, review: false });
  } finally {
    other.close();
  }
});

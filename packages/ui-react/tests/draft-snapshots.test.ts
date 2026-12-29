import { afterEach, describe, expect, test, vi } from "bun:test";
import { until } from "../../../tests/helpers/until.js";
import type { ClientMessage, Draft } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.ts";
import { draftHold } from "../src/lib/composer-send.ts";
import {
  createDraftStore,
  draftSnapshots,
  snapshotSaveList,
  type ComposerSnapshot,
} from "../src/stores/draft-state.ts";
import { permitImage, photoSetFile, SET_ID } from "./photo-set-fixtures.ts";
import { SESSION, snapshotHost, type SnapshotHost } from "./snapshot-host.ts";

// Outgoing snapshots (#3155, design brief rev 5 §2): the draft store's list
// and the draft client's saves, dispatch and recovery, against the fixture
// host that keeps #3588's rules. Odysseus fixtures only; no key, no network.

class FixtureSocket {
  static last: FixtureSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    FixtureSocket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  messages() {
    return this.sent
      .map((raw) => JSON.parse(raw) as ClientMessage)
      .filter(
        (f): f is Extract<ClientMessage, { type: "chat_message" }> => f.type === "chat_message",
      );
  }
}

const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const r of roots.splice(0)) r.dispose();
  } finally {
    if (vi.isFakeTimers()) vi.useRealTimers();
    Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
  }
});

// Snapshot saves and restores answer through promises. Exercise pending
// callbacks past the 800 ms save debounce without sleeping on the wall clock.
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const clock = {
  now: () => Bun.nanoseconds() / 1e6,
  sleep: turn,
};
async function throughDebounce() {
  await turn();
  vi.advanceTimersByTime(1_000);
  await turn();
}

const HELLO = {
  type: "server_hello",
  protocolRev: 5,
  capabilities: {
    sessionDrafts: true,
    chatRequestAck: true,
    composerFiles: true,
    sessionRecovery: true,
  },
  attachmentLimits: {
    maxFiles: 10,
    maxFileBytes: 25_000_000,
    maxTotalBytes: 50_000_000,
    poolBytes: 1_073_741_824,
  },
  sessionDraftLimits: {
    maxTextBytes: 65_536,
    maxDraftBytes: 8_388_608,
    maxDrafts: 100,
    maxTotalBytes: 268_435_456,
    maxOutgoingSnapshots: 10,
  },
};

function boot(host: SnapshotHost, hello: Record<string, unknown> = HELLO) {
  globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
  const ui = createBrainUiRoot({
    storage: null,
    request: host.request,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(ui);
  ui.stores.chat.getState().setActiveSession(SESSION);
  ui.connection.connect();
  const socket = FixtureSocket.last!;
  socket.open();
  socket.deliver(hello);
  socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false });
  socket.deliver({ type: "session_history", sessionId: SESSION, messages: [] });
  socket.deliver({ type: "status", sessionId: SESSION, status: "idle" });
  return {
    ui,
    socket,
    drafts: () => ui.stores.drafts.getState(),
    id: () => ui.stores.drafts.getState().idFor(SESSION),
  };
}

const snap = (
  over: Partial<ComposerSnapshot> & Pick<ComposerSnapshot, "snapshotId" | "requestId">,
): ComposerSnapshot => ({
  text: "Row past the Sirens.",
  files: [],
  state: "dispatched",
  createdAt: null,
  dispatch: "due",
  message: {
    type: "chat_message",
    text: over.text ?? "Row past the Sirens.",
    sessionId: SESSION,
    requestId: over.requestId,
    source: "typed",
  },
  ...over,
});

describe("the snapshot list", () => {
  test("Send again is two saves: the old one returns, then leaves as its successor is created", () => {
    const old = snap({
      snapshotId: "s-old",
      requestId: "r-old",
      retiring: true,
      dispatch: undefined,
    });
    const fresh = snap({ snapshotId: "s-new", requestId: "r-new", replaces: "s-old" });
    const write = { snapshotId: "s-old", requestId: "r-old", text: old.text, fileIds: [] };
    const first = snapshotSaveList({
      snapshots: [old, fresh],
      host: {
        revision: 2,
        edit: 1,
        sessionId: SESSION,
        attachmentIds: [],
        updatedAt: 0,
        snapshots: [{ ...write, state: "dispatched" }],
      },
    });
    expect(first).toEqual({ writes: [{ ...write, state: "returned" }], complete: false });
    const second = snapshotSaveList({
      snapshots: [old, fresh],
      host: {
        revision: 3,
        edit: -1,
        sessionId: SESSION,
        attachmentIds: [],
        updatedAt: 0,
        snapshots: [{ ...write, state: "returned" }],
      },
    });
    expect(second).toEqual({
      writes: [
        {
          snapshotId: "s-new",
          requestId: "r-new",
          text: fresh.text,
          fileIds: [],
          state: "dispatched",
        },
      ],
      complete: true,
    });
  });

  test("a refused creation gives the text and files back and names the full chat; Edit never merges", () => {
    const store = createDraftStore();
    const id = "draft-ithaca";
    store.getState().edit(id, SESSION, { text: "Ask Aeolus for the bag." });
    store
      .getState()
      .createSnapshot(
        id,
        SESSION,
        snap({ snapshotId: "s1", requestId: "r1", text: "Ask Aeolus for the bag." }),
        "Ask Aeolus for the bag.",
      );
    expect(store.getState().drafts[id]!.text).toBe("");
    store.getState().snapshotsRefused(id, ["s1"], 10);
    expect(store.getState().drafts[id]!.text).toBe("Ask Aeolus for the bag.");
    expect(store.getState().drafts[id]!.snapshots).toEqual([]);
    expect(store.getState().outgoingFull).toEqual({ draftId: id, sessionId: SESSION, limit: 10 });
    // A returned snapshot beside a newer draft: Edit is refused, nothing concatenated.
    store.getState().createSnapshot(
      id,
      SESSION,
      snap({
        snapshotId: "s2",
        requestId: "r2",
        text: "Ask Aeolus for the bag.",
        state: "returned",
        dispatch: undefined,
      }),
      "Ask Aeolus for the bag.",
    );
    store.getState().edit(id, SESSION, { text: "Steer for Ithaca." });
    expect(store.getState().editSnapshot(id, "s2")).toBe(false);
    expect(store.getState().drafts[id]!.text).toBe("Steer for Ithaca.");
    store.getState().edit(id, SESSION, { text: "" });
    expect(store.getState().editSnapshot(id, "s2")).toBe(true);
    expect(store.getState().drafts[id]!.text).toBe("Ask Aeolus for the bag.");
    expect(store.getState().drafts[id]!.snapshots).toEqual([]);
  });

  test("Delete… removes only a returned snapshot", () => {
    const store = createDraftStore();
    store
      .getState()
      .createSnapshot(
        "d",
        SESSION,
        snap({ snapshotId: "held", requestId: "r1", state: "held", dispatch: undefined }),
        "",
      );
    store.getState().deleteSnapshot("d", "held");
    expect(store.getState().drafts.d!.snapshots).toHaveLength(1);
    store.getState().patchSnapshot("d", "held", { state: "returned", why: { kind: "cancelled" } });
    store.getState().deleteSnapshot("d", "held");
    expect(store.getState().drafts.d!.snapshots).toHaveLength(0);
  });
});

describe("the draft client", () => {
  test("a host without maxOutgoingSnapshots keeps the tab-local path", () => {
    const host = snapshotHost();
    const { drafts } = boot(host, { ...HELLO, sessionDraftLimits: undefined });
    expect(drafts().snapshotsOn).toBe(false);
  });

  test("an all-ready Send records a dispatched snapshot in the save that clears the composer, then sends once from that revision", async () => {
    vi.useFakeTimers();
    const host = snapshotHost();
    const { drafts, socket, id } = boot(host);
    const draftId = id();
    const fileId = host.storeFile(draftId, "crew-list.txt");
    const file = { ...host.files.get(fileId)! } as never;
    drafts().edit(draftId, SESSION, {
      text: "Read the crew list.",
      files: [{ file, lineage: draftId }],
    });
    drafts().createSnapshot(
      draftId,
      SESSION,
      snap({
        snapshotId: "s1",
        requestId: "r1",
        text: "Read the crew list.",
        files: [{ fileId, file }],
      }),
      "Read the crew list.",
    );
    await until(() => socket.messages().length === 1, "the message is sent", undefined, { clock });
    const creating = host.saves.find((s) => s.body.snapshots?.length)!;
    expect(creating.body.text, "the same save clears the composer").toBe("");
    expect(creating.body.fileIds ?? [], "the files moved into the snapshot").toEqual([]);
    expect(creating.body.snapshots).toEqual([
      {
        snapshotId: "s1",
        requestId: "r1",
        text: "Read the crew list.",
        fileIds: [fileId],
        state: "dispatched",
      },
    ]);
    const frame = socket.messages()[0]!;
    expect(frame.requestId).toBe("r1");
    expect(frame.draftRef).toEqual({ draftId, revision: host.rows.get(draftId)!.revision });
    expect(frame.attachmentRefs).toEqual([{ kind: "attachment", fileId }]);
    // Accepted: the host releases it in place, and this tab drops it before any later save (#3733).
    host.accept(frame);
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
    expect(drafts().drafts[draftId]?.snapshots ?? []).toEqual([]);
    await throughDebounce();
    expect(socket.messages(), "sent once").toHaveLength(1);
  });

  test("Send reaches the host with the page's timers paused: the snapshot step waits on no timer tick", async () => {
    // A page whose clock is paused (answer delivery's liveness proof installs
    // one) still sends: before snapshots Send emitted its frame at once, and
    // the snapshot save that now precedes it must not wait for a timer.
    const host = snapshotHost();
    const { drafts, socket, id } = boot(host);
    const draftId = id();
    await until(() => drafts().supported === true, "drafts are on");
    const real = globalThis.setTimeout;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
    Object.defineProperty(globalThis, "setTimeout", {
      ...descriptor,
      value: (() => 0) as unknown as typeof setTimeout,
    });
    try {
      drafts().edit(draftId, SESSION, { text: "Hold fast to the mast." });
      drafts().createSnapshot(
        draftId,
        SESSION,
        snap({ snapshotId: "s1", requestId: "r1", text: "Hold fast to the mast." }),
        "Hold fast to the mast.",
      );
      const end = Date.now() + 4_000;
      while (socket.messages().length === 0 && Date.now() < end)
        await new Promise((resolve) => real(resolve, 10));
    } finally {
      Object.defineProperty(globalThis, "setTimeout", descriptor);
    }
    expect(
      host.saves.some((s) => s.body.snapshots?.some((x) => x.snapshotId === "s1")),
      "the creating save went out",
    ).toBe(true);
    expect(
      socket.messages().map((m) => m.requestId),
      "and the message after it",
    ).toEqual(["r1"]);
  });

  test("one sent while a follow-up is being edited waits behind it, with no turn running (#6571)", async () => {
    vi.useFakeTimers();
    const host = snapshotHost();
    const queueing = { ...HELLO.capabilities, followUpQueue: true, followUpActions: true };
    const { ui, drafts, socket, id } = boot(host, { ...HELLO, capabilities: queueing });
    const bag = { id: "fu-bag", text: "Keep the bag shut.", queuedAt: 1, editable: true };
    socket.deliver({
      type: "session_queue",
      sessionId: SESSION,
      followUps: [bag],
      waiting: { id: bag.id, remainingMs: 60_000 },
    });
    const chat = () => {
      const { messages, isStreaming } = ui.stores.chat.getState().buffers[SESSION]!;
      return { messages, isStreaming };
    };
    const before = chat();
    expect(before.isStreaming, "no turn runs").toBe(false);
    const text = "Hold fast to the mast.";
    drafts().edit(id(), SESSION, { text });
    drafts().createSnapshot(id(), SESSION, snap({ snapshotId: "s1", requestId: "r1", text }), text);
    await until(() => socket.messages().length === 1, "the message is sent", undefined, { clock });
    expect(ui.stores.followUp.getState().local[SESSION]?.map((f) => f.text)).toEqual([text]);
    expect(chat(), "nothing of it is in the chat").toEqual(before);
  });

  test("a photo set sent while a turn runs waits as its own record, not only as a number of files (#6586)", async () => {
    vi.useFakeTimers();
    const host = snapshotHost();
    const queueing = { ...HELLO.capabilities, followUpQueue: true };
    const { ui, drafts, socket, id } = boot(host, { ...HELLO, capabilities: queueing });
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, turnId: "turn-1" });
    socket.deliver({ type: "text_delta", sessionId: SESSION, turnId: "turn-1", text: "Sailing" });
    const fileId = host.storeFile(id(), "photo-set");
    const file = { ...photoSetFile(37), fileId };
    const text = "List every label.";
    drafts().edit(id(), SESSION, { text });
    drafts().createSnapshot(
      id(),
      SESSION,
      snap({ snapshotId: "s1", requestId: "r1", text, files: [{ fileId, file }] }),
      text,
    );
    await until(() => socket.messages().length === 1, "the message is sent", undefined, { clock });
    const local = ui.stores.followUp.getState().local[SESSION];
    expect(local?.map((f) => f.attachmentFiles)).toEqual([[file]]);
  });

  test("a message restored to the chat shows its own picture and none of its set's contact sheets (#6586)", async () => {
    vi.useFakeTimers();
    const { ui, drafts, socket, id } = boot(snapshotHost());
    const frame = (fileId: string, data: string) => ({
      mediaType: "image/jpeg" as const,
      data,
      fileId,
    });
    const files = [permitImage, photoSetFile(37)];
    drafts().beginSnapshotSend({
      requestId: "r1",
      draftId: id(),
      sessionId: SESSION,
      text: "List every label.",
      attachments: [],
      attachmentFiles: files.map((file) => ({ file, lineage: id() })),
      draftRef: null,
      message: {
        type: "chat_message",
        text: "List every label.",
        attachments: [
          frame(SET_ID, "AAAA"),
          frame(permitImage.fileId, "BBBB"),
          frame(SET_ID, "CCCC"),
        ],
      },
      unconfirmedAs: "disconnected",
    });
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
    const row = ui.stores.chat
      .getState()
      .buffers[SESSION]!.messages.find((m) => m.role === "user")!;
    expect(row.attachmentFiles).toEqual(files);
    expect(row.attachments).toEqual([
      { previewUrl: "data:image/jpeg;base64,BBBB", mediaType: "image/jpeg" },
    ]);
  });

  test("a held snapshot grows as its uploads store, then dispatches once with all of them", async () => {
    const host = snapshotHost();
    const { drafts, socket, id } = boot(host);
    const draftId = id();
    drafts().createSnapshot(
      draftId,
      SESSION,
      snap({
        snapshotId: "s1",
        requestId: "r1",
        text: "Chart and permit.",
        state: "held",
        dispatch: undefined,
        uploads: ["q1"],
      }),
      "",
    );
    await until(() => host.snapshotsOf(draftId).length === 1, "the held snapshot is saved");
    expect(host.snapshotsOf(draftId)[0]!.state).toBe("held");
    expect(socket.messages()).toHaveLength(0);
    const fileId = host.storeFile(draftId, "chart.txt");
    drafts().snapshotStored(draftId, "s1", "q1", { ...host.files.get(fileId)! } as never);
    await until(() => socket.messages().length === 1, "dispatched once its file is stored");
    expect(
      host.saves.filter((s) => s.status === 200).map((s) => s.body.snapshots?.[0]?.state),
    ).toEqual(["held", "held", "dispatched"]);
    expect(socket.messages()[0]!.attachmentRefs).toEqual([{ kind: "attachment", fileId }]);
  });

  test("409 DRAFT_OUTGOING_FULL sends nothing and gives the text back; Cancel of a held one still saves at 10 of 10", async () => {
    const host = snapshotHost();
    const { drafts, socket, id } = boot(host);
    const draftId = id();
    drafts().createSnapshot(
      draftId,
      SESSION,
      snap({
        snapshotId: "held",
        requestId: "r-held",
        text: "Wait for the wind.",
        state: "held",
        dispatch: undefined,
        uploads: ["q1"],
      }),
      "",
    );
    await until(() => host.count() === 1, "the held one is saved");
    host.seed(
      "draft-other-device",
      Array.from({ length: 9 }, (_, i) => ({
        snapshotId: `o${i}`,
        requestId: `ro${i}`,
        text: `Oar ${i}`,
        state: "returned" as const,
      })),
    );
    drafts().edit(draftId, SESSION, { text: "Turn back to Aeaea." });
    drafts().createSnapshot(
      draftId,
      SESSION,
      snap({ snapshotId: "s11", requestId: "r11", text: "Turn back to Aeaea." }),
      "Turn back to Aeaea.",
    );
    await until(() => drafts().outgoingFull !== null, "the chat is full");
    expect(socket.messages()).toHaveLength(0);
    expect(drafts().drafts[draftId]!.text).toBe("Turn back to Aeaea.");
    drafts().patchSnapshot(draftId, "held", {
      state: "returned",
      why: { kind: "cancelled" },
      uploads: [],
    });
    await until(
      () => host.snapshotsOf(draftId)[0]?.state === "returned",
      "Cancel saves in place at 10 of 10",
    );
    expect(host.count()).toBe(10);
  });

  test("acceptance with other snapshots left keeps the draft at the next revision, without a conflict", async () => {
    const host = snapshotHost();
    host.seed("draft-ithaca", [
      { snapshotId: "kept", requestId: "r0", text: "Moly for Circe.", state: "returned" },
    ]);
    const { drafts, socket, id } = boot(host);
    await until(
      () => (drafts().drafts["draft-ithaca"]?.snapshots?.length ?? 0) === 1,
      "the returned snapshot is restored",
    );
    expect(id()).toBe("draft-ithaca");
    drafts().createSnapshot(
      "draft-ithaca",
      SESSION,
      snap({ snapshotId: "s1", requestId: "r1" }),
      "",
    );
    await until(() => socket.messages().length === 1, "sent");
    const frame = socket.messages()[0]!;
    expect(host.accept(frame)).toBe("consumed");
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
    expect(
      drafts().drafts["draft-ithaca"]!.host!.revision,
      "the host's next revision, known without a read",
    ).toBe(host.rows.get("draft-ithaca")!.revision);
    drafts().edit("draft-ithaca", SESSION, { text: "Steer between Scylla and Charybdis." });
    await until(
      () => host.rows.get("draft-ithaca")!.text === "Steer between Scylla and Charybdis.",
      "the next edit saves",
    );
    expect(
      host.saves.filter((s) => s.status === 409),
      "never a conflict",
    ).toHaveLength(0);
    expect(
      host.snapshotsOf("draft-ithaca").map((s) => s.snapshotId),
      "the accepted one is never listed again",
    ).toEqual(["kept"]);
    expect(drafts().drafts["draft-ithaca"]!.conflict).toBeNull();
  });

  test("a dispatched snapshot restored after reload reads as unconfirmed and never sends by itself", async () => {
    vi.useFakeTimers();
    const host = snapshotHost();
    host.seed("draft-ithaca", [
      { snapshotId: "s1", requestId: "r1", text: "Did Penelope get my word?", state: "dispatched" },
    ]);
    const { drafts, socket } = boot(host);
    await until(
      () => drafts().sends.r1?.state === "unconfirmed",
      "the restored send is unconfirmed",
      undefined,
      { clock },
    );
    expect(drafts().sends.r1!.snapshotId).toBe("s1");
    await throughDebounce();
    expect(socket.messages()).toHaveLength(0);
    // Check: one recovery read, which proves acceptance.
    host.setRecovery({ revision: 4, latestRequestId: "r1" });
    await roots[0]!.connection.drafts.check("r1");
    expect(host.recoveryReads).toEqual([SESSION]);
    expect(drafts().drafts["draft-ithaca"]?.snapshots ?? []).toEqual([]);
  });

  test("several dispatched snapshots restored together are each taken in once, never again by a change made while handling one (#5264)", async () => {
    vi.useFakeTimers();
    const host = snapshotHost();
    host.seed("draft-ithaca", [
      { snapshotId: "s1", requestId: "r1", text: "Did Penelope get my word?", state: "dispatched" },
      { snapshotId: "s2", requestId: "r2", text: "Is the bow still strung?", state: "dispatched" },
      {
        snapshotId: "s3",
        requestId: "r3",
        text: "Keep the suitors at the table.",
        state: "dispatched",
      },
    ]);
    const adopted: Record<string, number> = {};
    globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
    const ui = createBrainUiRoot({
      storage: null,
      request: host.request,
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    roots.push(ui);
    // Count each time the client takes a restored send in: one that handles a
    // change inside another's handling acts on a list it already worked through.
    const begin = ui.stores.drafts.getState().beginSnapshotSend;
    ui.stores.drafts.setState({
      beginSnapshotSend: (input) => {
        adopted[input.requestId] = (adopted[input.requestId] ?? 0) + 1;
        begin(input);
      },
    });
    ui.stores.chat.getState().setActiveSession(SESSION);
    ui.connection.connect();
    const socket = FixtureSocket.last!;
    socket.open();
    socket.deliver(HELLO);
    await until(
      () =>
        ["r1", "r2", "r3"].every(
          (r) => ui.stores.drafts.getState().sends[r]?.state === "unconfirmed",
        ),
      "all three are unconfirmed",
      undefined,
      { clock },
    );
    await throughDebounce();
    expect(adopted, "each restored send is taken in once").toEqual({ r1: 1, r2: 1, r3: 1 });
    expect(socket.messages()).toHaveLength(0);
  });

  test("a refresh that finds many drafts reads a few at once and takes them in the host's order (#5264)", async () => {
    const host = snapshotHost();
    const ids = [
      "aeolus",
      "circe",
      "calypso",
      "nausicaa",
      "scylla",
      "charybdis",
      "polyphemus",
      "tiresias",
    ].map((name) => `draft-${name}`);
    ids.forEach((id, i) => host.seed(id, [], null, `Note ${i + 1} from the voyage.`));
    let out = 0;
    let most = 0;
    // Answer the parallel reads in reverse order. A client restoring in
    // completion order must disagree with the host's listing.
    const waiting: Array<() => void> = [];
    const replies: string[] = [];
    const request = async (url: string, init: RequestInit = {}) => {
      // A read of one draft: the list is not one.
      if (
        (init.method ?? "GET") !== "GET" ||
        !/\/drafts\/[^/]+$/.test(new URL(url, "http://fixture.invalid").pathname)
      )
        return host.request(url, init);
      most = Math.max(most, ++out);
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length === 1)
          queueMicrotask(() => {
            for (const release of waiting.splice(0).reverse()) release();
          });
      });
      try {
        const response = await host.request(url, init);
        replies.push(new URL(url, "http://fixture.invalid").pathname.split("/").at(-1)!);
        return response;
      } finally {
        out--;
      }
    };
    const { ui } = boot({ ...host, request });
    const restored: string[] = [];
    const restore = ui.stores.drafts.getState().restore;
    ui.stores.drafts.setState({
      restore: (draft) => {
        restored.push(draft.draftId);
        restore(draft);
      },
    });
    await until(
      () => ids.every((id) => ui.stores.drafts.getState().drafts[id]),
      "every draft is restored",
    );
    expect(most, "four reads at a time, never one by one nor all at once").toBe(4);
    expect(replies.slice(0, 4), "the first batch replies in reverse order").toEqual(
      ids.slice(0, 4).reverse(),
    );
    expect(restored, "taken in as the host listed them").toEqual(
      [...host.rows.keys()].filter((id) => ids.includes(id)),
    );
  });

  test("Send again returns the old snapshot, then replaces it, and sends the new request once", async () => {
    const host = snapshotHost();
    host.seed("draft-ithaca", [
      { snapshotId: "s1", requestId: "r1", text: "Did Penelope get my word?", state: "dispatched" },
    ]);
    const { drafts, socket } = boot(host);
    await until(() => drafts().sends.r1?.state === "unconfirmed", "restored as unconfirmed");
    expect(roots[0]!.connection.drafts.resendSnapshot("r1")).toBe(true);
    await until(() => socket.messages().length === 1, "the new request is sent");
    const frame = socket.messages()[0]!;
    expect(frame.requestId).not.toBe("r1");
    expect(host.snapshotsOf("draft-ithaca").map((s) => [s.requestId, s.state])).toEqual([
      [frame.requestId!, "dispatched"],
    ]);
    expect(
      host.saves
        .filter((s) => s.status === 200)
        .map((s) => s.body.snapshots!.map((x) => `${x.requestId}:${x.state}`).join()),
    ).toEqual(["r1:returned", `${frame.requestId}:dispatched`]);
  });

  /** A message the host accepted, and the socket lost before it could say so (#6771). */
  async function lostAcceptance(
    host: SnapshotHost,
    before?: (page: ReturnType<typeof boot>) => void,
    files: (draftId: string) => ComposerSnapshot["files"] = () => [],
  ) {
    const page = boot(host);
    const { socket, drafts, id } = page;
    drafts().createSnapshot(
      id(),
      SESSION,
      snap({ snapshotId: "s1", requestId: "r1", files: files(id()) }),
      "",
    );
    await until(() => socket.messages().length === 1, "the message is sent");
    const draftId = socket.messages()[0]!.draftRef!.draftId;
    expect(host.accept(socket.messages()[0]!)).toBe("consumed");
    before?.(page);
    socket.close();
    expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
    const saves = host.calls.filter((c) => c.startsWith("PUT")).length;
    await until(() => FixtureSocket.last !== socket, "the page reconnects");
    const next = FixtureSocket.last!;
    next.open();
    next.deliver(HELLO);
    next.deliver({ type: "session_history", sessionId: SESSION, messages: [] });
    next.deliver({ type: "status", sessionId: SESSION, status: "idle" });
    await until(() => !drafts().drafts[draftId]?.host, "the page knows its draft is gone");
    // The loop had no delay: a few rounds of every timer show it.
    for (let i = 0; i < 20; i++) await Bun.sleep(1);
    return {
      ...page,
      socket: next,
      draftId,
      saves: () => host.calls.filter((c) => c.startsWith("PUT")).slice(saves),
    };
  }

  test("an accepted message whose answer was lost is not saved again and again", async () => {
    const host = snapshotHost();
    const { drafts, id, draftId, saves } = await lostAcceptance(host);
    expect(saves().length).toBeLessThanOrEqual(1);
    expect(id()).not.toBe(draftId);
    expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
    expect(draftSnapshots(drafts().drafts[id()]).map((s) => [s.requestId, s.text])).toEqual([
      ["r1", "Row past the Sirens."],
    ]);
  });

  test("text typed after the loss is saved in its chat, without the lost message, and may be sent", async () => {
    const host = snapshotHost();
    const { ui, drafts, id, draftId, saves } = await lostAcceptance(host);
    const known = saves().length;
    drafts().edit(id(), SESSION, { text: "Wax for every ear" });
    await until(() => saves().length > known, "the new text is saved");
    await until(() => drafts().drafts[id()]?.host?.edit === drafts().drafts[id()]?.edit, "stored");
    expect(saves().length).toBe(known + 1);
    const row = host.rows.get(id())!;
    expect(row).toMatchObject({ sessionId: SESSION, text: "Wax for every ear" });
    expect(row.snapshots ?? []).toEqual([]);
    expect(host.rows.get(draftId)?.deleted).toBe(true);
    expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
    expect(draftSnapshots(drafts().drafts[id()])).toHaveLength(1);
    // The lost message does not hold the next one.
    expect(draftHold(ui, drafts().drafts[id()])).toMatchObject({ waitsForLastMessage: false });
  });

  test("text typed before the page learns of the loss stays in its chat, under a new id", async () => {
    const host = snapshotHost();
    const { drafts, id, draftId } = await lostAcceptance(host, (page) =>
      page.drafts().edit(page.id(), SESSION, { text: "Wax for every ear" }),
    );
    await until(() => host.rows.get(id())?.text === "Wax for every ear", "saved");
    expect(id()).not.toBe(draftId);
    expect(host.rows.get(id())!.sessionId).toBe(SESSION);
    expect(draftSnapshots(drafts().drafts[id()]).map((s) => s.requestId)).toEqual(["r1"]);
  });

  test("Send again after the loss reaches the host once, under a new request and a new draft", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, id, draftId, saves } = await lostAcceptance(host);
    const known = saves().length;
    expect(ui.connection.drafts.resendSnapshot("r1")).toBe(true);
    await until(() => socket.messages().length > 0, "the new request is sent");
    for (let i = 0; i < 20; i++) await Bun.sleep(1);
    expect(socket.messages()).toHaveLength(1);
    const frame = socket.messages()[0]!;
    expect(frame.requestId).not.toBe("r1");
    expect(frame.text).toBe("Row past the Sirens.");
    expect(frame.draftRef!.draftId).toBe(id());
    expect(frame.draftRef!.draftId).not.toBe(draftId);
    expect(saves()).toHaveLength(known + 1);
    expect(host.snapshotsOf(id()).map((s) => s.requestId)).toEqual([frame.requestId!]);
    expect(host.accept(frame)).toBe("consumed");
    socket.deliver({
      type: "session_info",
      sessionId: SESSION,
      isNew: false,
      requestId: frame.requestId,
    });
    await until(() => drafts().sends[frame.requestId!]?.state === "accepted", "accepted");
    expect(draftSnapshots(drafts().drafts[id()])).toEqual([]);
  });

  test("a message with files cannot be sent again from here: it returns, its files to be chosen again", async () => {
    const file = photoSetFile(2);
    const store = createDraftStore();
    const s = () => store.getState();
    s().createSnapshot(
      s().idFor(SESSION),
      SESSION,
      snap({ snapshotId: "s1", requestId: "r1", files: [{ fileId: file.fileId, file }] }),
      "",
    );
    const old = s().idFor(SESSION);
    s().beginSnapshotSend({
      requestId: "r1",
      draftId: old,
      sessionId: SESSION,
      text: "Row past the Sirens.",
      attachments: [],
      snapshotId: "s1",
      draftRef: null,
      message: snap({ snapshotId: "s1", requestId: "r1" }).message!,
      unconfirmedAs: "disconnected",
    });
    s().hostGone(old);
    const now = s().idFor(SESSION);
    expect(now).not.toBe(old);
    s().resendSnapshot(now, "s1", {
      snapshotId: "s2",
      requestId: "r2",
      message: snap({ snapshotId: "s2", requestId: "r2" }).message!,
    });
    const [kept, ...rest] = draftSnapshots(s().drafts[now]);
    expect(rest).toEqual([]);
    expect(kept).toMatchObject({ snapshotId: "s1", state: "returned", why: { kind: "failed" } });
    expect(snapshotSaveList(s().drafts[now]!).writes).toEqual([]);
    expect(s().editSnapshot(now, "s1")).toBe(true);
    // The original belongs to the draft that is gone, so it reads as one to choose again.
    expect(s().drafts[now]!.files).toEqual([{ file, lineage: old }]);
  });

  test("a message the host never stored is still saved and sent when its draft is gone", async () => {
    const host = snapshotHost();
    const { socket, drafts, id } = boot(host);
    drafts().edit(id(), SESSION, { text: "Wax for every ear" });
    await until(() => !!drafts().drafts[id()]?.host, "stored");
    const old = id();
    host.rows.get(old)!.deleted = true;
    drafts().createSnapshot(
      old,
      SESSION,
      snap({ snapshotId: "s1", requestId: "r1" }),
      "Wax for every ear",
    );
    await until(() => socket.messages().length === 1, "the message is sent");
    expect(socket.messages()[0]!.draftRef!.draftId).not.toBe(old);
    expect(host.snapshotsOf(id()).map((s) => s.requestId)).toEqual(["r1"]);
  });

  test("Send again of a lost message with files gives it back to the reader, and sends nothing", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, id, draftId, saves } = await lostAcceptance(
      host,
      undefined,
      (draft) => {
        const fileId = host.storeFile(draft, "harbours.txt");
        const { draftId: _lineage, ...file } = host.files.get(fileId)!;
        return [{ fileId, file }];
      },
    );
    const known = saves().length;
    expect(ui.connection.drafts.resendSnapshot("r1")).toBe(false);
    for (let i = 0; i < 20; i++) await Bun.sleep(1);
    expect(socket.messages()).toEqual([]);
    expect(saves()).toHaveLength(known);
    expect(drafts().sends.r1).toBeUndefined();
    expect(drafts().editSnapshot(id(), "s1")).toBe(true);
    expect(drafts().drafts[id()]).toMatchObject({
      text: "Row past the Sirens.",
      files: [{ lineage: draftId }],
    });
  });

  test("a lost message stays through the next one's acceptance and another device's edit", async () => {
    const host = snapshotHost();
    const { socket, drafts, id } = await lostAcceptance(host);
    const lost = () => draftSnapshots(drafts().drafts[id()]).map((s) => s.requestId);
    drafts().createSnapshot(id(), SESSION, snap({ snapshotId: "s3", requestId: "r3" }), "");
    await until(() => socket.messages().length === 1, "the next message is sent");
    expect(host.accept(socket.messages()[0]!)).toBe("consumed");
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r3" });
    await until(() => drafts().sends.r3?.state === "accepted", "accepted");
    expect(lost()).toEqual(["r1"]);
    drafts().edit(id(), SESSION, { text: "Wax" });
    await until(
      () => drafts().drafts[id()]?.host?.edit === drafts().drafts[id()]?.edit,
      "its text is stored",
    );
    host.rows.get(id())!.revision++;
    host.rows.get(id())!.text = "Wax for every ear";
    drafts().restore(
      (await (await host.request(`https://x.invalid/api/drafts/${id()}`)).json()) as Draft,
    );
    expect(drafts().drafts[id()]!.text).toBe("Wax for every ear");
    expect(lost()).toEqual(["r1"]);
  });

  test("a full queue gives back the new message, never the lost one", async () => {
    const host = snapshotHost({ limit: 1 });
    const { drafts, id } = await lostAcceptance(host);
    host.seed("draft-pylos", [
      { snapshotId: "s9", requestId: "r9", text: "Which wind for Pylos?", state: "held" },
    ]);
    drafts().createSnapshot(
      id(),
      SESSION,
      snap({ snapshotId: "s3", requestId: "r3", text: "Mind the rocks" }),
      "",
    );
    await until(() => drafts().outgoingFull !== null, "the queue is full");
    const mine = Object.values(drafts().drafts).find((d) => d.text === "Mind the rocks")!;
    expect(draftSnapshots(mine).map((s) => s.requestId)).toEqual(["r1"]);
  });
});

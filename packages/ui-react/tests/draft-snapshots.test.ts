import { afterEach, describe, expect, test, vi } from "bun:test";
import { until } from "../../../tests/helpers/until.js";
import type { AttachmentFile, ClientMessage, Draft } from "@schlessera/brain-ui-sdk/protocol";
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

type Combined = Extract<ClientMessage, { type: "draft_save_and_send" }>;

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
  /** The combined sends (#6281). */
  combined() {
    return this.sent
      .map((raw) => JSON.parse(raw) as ClientMessage)
      .filter((f): f is Combined => f.type === "draft_save_and_send");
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
      {
        previewUrl: "data:image/jpeg;base64,BBBB",
        fileId: permitImage.fileId,
        mediaType: "image/jpeg",
      },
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

describe("one Send in one frame (#6281)", () => {
  const COMBINED = {
    ...HELLO,
    capabilities: { ...HELLO.capabilities, draftSaveAndSend: true },
  };
  const TEXT = "Row past the Sirens.";
  const puts = (host: SnapshotHost) => host.calls.filter((c) => c.startsWith("PUT"));
  const rows = (ui: BrainUiRoot, session = SESSION) =>
    ui.stores.chat
      .getState()
      .buffers[session]!.messages.filter((m) => m.role === "user" || m.content)
      .map((m) => [m.role, m.content]);
  /** Everything a page still does by itself, given every timer it set. */
  async function quiet() {
    for (let i = 0; i < 20; i++) await Bun.sleep(1);
  }
  /** Lists carry the drafts themselves when asked to (#6283); returns how many they did. */
  function withBodies(host: SnapshotHost) {
    const plain = host.request;
    let count = 0;
    host.request = async (url, init) => {
      const response = await plain(url, init);
      if (!url.includes("include=body")) return response;
      const list = (await response.json()) as { drafts: Draft[] };
      const bodies = await Promise.all(
        list.drafts.map(async ({ draftId }) => (await plain(`/drafts/${draftId}`)).json()),
      );
      count += bodies.length;
      return Response.json({ ...list, draftCount: bodies.length, bodies, omittedDraftIds: [] });
    };
    return () => count;
  }
  /** Type a message and send it. */
  function send(page: ReturnType<typeof boot>, over: Partial<ComposerSnapshot> = {}) {
    const text = over.text ?? TEXT;
    const s = snap({ snapshotId: "s1", requestId: "r1", ...over, text });
    page.drafts().edit(page.id(), SESSION, { text });
    page.drafts().createSnapshot(page.id(), SESSION, s, text);
  }
  async function sent(host: SnapshotHost, hello: Record<string, unknown> = COMBINED) {
    const page = boot(host, hello);
    send(page);
    await until(() => page.socket.combined().length === 1, "the combined send");
    return { ...page, frame: page.socket.combined()[0]! };
  }
  function answer(socket: FixtureSocket, text: string, sessionId = SESSION, turnId = "turn-1") {
    socket.deliver({ type: "text_delta", sessionId, turnId, text });
  }
  /** The socket goes, and the next one is greeted as the first was. */
  async function reconnect(socket: FixtureSocket, hello: Record<string, unknown> = COMBINED) {
    socket.close();
    await until(() => FixtureSocket.last !== socket, "the page reconnects");
    const next = FixtureSocket.last!;
    next.open();
    next.deliver(hello);
    next.deliver({ type: "session_history", sessionId: SESSION, messages: [] });
    next.deliver({ type: "status", sessionId: SESSION, status: "idle" });
    return next;
  }

  test("a host that takes it gets the save and the message once, and nothing else is sent or saved", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, id, frame } = await sent(host);
    const draftId = id();
    expect(frame).toMatchObject({
      draftId,
      ifMatch: 0,
      save: {
        sessionId: SESSION,
        text: "",
        snapshots: [{ requestId: "r1", text: TEXT, state: "dispatched" }],
      },
      message: { type: "chat_message", text: TEXT, sessionId: SESSION, requestId: "r1" },
    });
    expect(frame.message.draftRef, "the host names its own revision").toBeUndefined();
    expect(rows(ui)).toEqual([["user", TEXT]]);
    const { receipt, message } = await host.command(frame);
    socket.deliver(receipt);
    expect(drafts().drafts[draftId]!.host!.revision).toBe(1);
    expect(host.accept(message!)).toBe("consumed");
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
    await quiet();
    expect(drafts().sends.r1).toMatchObject({ state: "accepted" });
    expect(drafts().drafts[draftId]?.snapshots ?? []).toEqual([]);
    expect(puts(host)).toEqual([]);
    expect(socket.combined()).toHaveLength(1);
    expect(socket.messages()).toEqual([]);
    expect(host.saves).toHaveLength(1);
  });

  test("answers that come before the save's receipt give one user entry and one answer; another chat goes on", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, frame } = await sent(host);
    // The reader looks into another running chat and comes back.
    ui.stores.chat.getState().setActiveSession("nestor-pylos");
    ui.stores.chat.getState().setActiveSession(SESSION);
    const { receipt, message } = await host.command(frame);
    host.accept(message!);
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
    answer(socket, "The wax holds.");
    answer(socket, "Pylos answers.", "nestor-pylos", "turn-2");
    await until(() => rows(ui).length === 2, "the answer is shown");
    expect(rows(ui)).toEqual([
      ["user", TEXT],
      ["assistant", "The wax holds."],
    ]);
    expect(drafts().sends.r1).toMatchObject({ state: "accepted" });
    socket.deliver(receipt);
    await quiet();
    expect(rows(ui)).toEqual([
      ["user", TEXT],
      ["assistant", "The wax holds."],
    ]);
    expect(ui.stores.chat.getState().buffers["nestor-pylos"]!.messages.at(-1)!.content).toBe(
      "Pylos answers.",
    );
    expect(drafts().sends.r1).toMatchObject({ state: "accepted" });
    expect(host.saves).toHaveLength(1);
    expect(puts(host)).toEqual([]);
  });

  describe("a host that runs no agent refuses the whole command (#3136)", () => {
    const REASON = "The server was not told to trust this repository, so its code does not run.";
    const refusal = (draftId: string) => ({
      type: "draft_save_receipt",
      draftId,
      requestId: "r1",
      status: 503,
      error: {
        error: "capability_unavailable",
        capabilityId: "agent_turns",
        reason: "pre_trust",
        message: REASON,
      },
    });

    test("the message comes back once with the reason, and only the draft is saved", async () => {
      const host = snapshotHost();
      // Every save as it leaves the page, also one the host would refuse or answer from before.
      const wire: unknown[] = [];
      const keys: (string | null)[] = [];
      const plain = host.request;
      host.request = async (url, init) => {
        if (init?.method === "PUT") {
          const headers = new Headers(init.headers);
          const { snapshots } = JSON.parse(String(init.body)) as Pick<Draft, "snapshots">;
          const listed = snapshots?.map((s) => [s.requestId, s.text, s.state]);
          wire.push([headers.get("if-match"), listed]);
          keys.push(headers.get("idempotency-key"));
        }
        return plain(url, init);
      };
      const { ui, socket, drafts, id, frame } = await sent(host);
      expect(frame.save.snapshots, "the command asks to dispatch it").toMatchObject([
        { requestId: "r1", state: "dispatched" },
      ]);
      const draftId = id();
      // Another request's is not this send's answer.
      socket.deliver({ ...refusal(draftId), requestId: "r9" });
      expect(drafts().sends.r1, "ONLY_ITS_OWN_ANSWER").toMatchObject({ state: "pending" });
      socket.deliver(refusal(draftId));
      expect(drafts().sends.r1).toMatchObject({ state: "refused" });
      expect(drafts().drafts[draftId]!.snapshots).toMatchObject([
        {
          requestId: "r1",
          text: TEXT,
          state: "returned",
          why: { kind: "refused", reason: REASON },
        },
      ]);
      expect(rows(ui), "the transcript does not say it was sent").toEqual([]);
      await Bun.sleep(0);
      // The save itself did not fail: nothing says so, and the next one does not wait as after a failure.
      expect(drafts().drafts[draftId]!.failure, "NO_FALSE_SAVE_FAILURE").toBeNull();
      await until(() => host.snapshotsOf(draftId)[0]?.state === "returned", "DRAFT_IS_KEPT");
      await quiet();
      // A host creates no returned snapshot: it is stored held, which never sends by itself, then returned.
      // The refused command's own save would be answered 200 too, and store it as dispatched.
      expect(wire, "HELD_THEN_RETURNED").toEqual([
        ["0", [["r1", TEXT, "held"]]],
        ["1", [["r1", TEXT, "returned"]]],
      ]);
      expect(keys, "REFUSED_SAVE_IS_NOT_SENT").not.toContain(frame.idempotencyKey);
      expect(host.saves.map((s) => s.status)).toEqual([200, 200]);
      expect(host.snapshotsOf(draftId)).toMatchObject([
        { requestId: "r1", text: TEXT, state: "returned" },
      ]);
      expect(socket.combined(), "NOT_ASKED_AGAIN").toHaveLength(1);
      expect(socket.messages()).toEqual([]);
      expect(drafts().drafts[draftId]!.snapshots![0]!.unstored).toBeUndefined();
      // Once stored, a list without it is the host's word: it is not stored again.
      expect(
        snapshotSaveList({ ...drafts().drafts[draftId]!, host: null } as never).writes,
      ).toMatchObject([{ state: "returned" }]);
    });

    test("text typed meanwhile stays, and the message can be sent again when the host allows it", async () => {
      const host = snapshotHost();
      const { ui, socket, drafts, id } = await sent(host);
      const draftId = id();
      drafts().edit(draftId, SESSION, { text: "Then rest." });
      socket.deliver(refusal(draftId));
      await until(
        () =>
          host.rows.get(draftId)?.text === "Then rest." &&
          host.snapshotsOf(draftId)[0]?.state === "returned",
        "both are saved",
      );
      expect(drafts().drafts[draftId]!.conflict).toBeNull();
      drafts().edit(draftId, SESSION, { text: "" });
      expect(drafts().editSnapshot(draftId, "s1")).toBe(true);
      expect(drafts().drafts[draftId]!.text).toBe(TEXT);
      drafts().createSnapshot(draftId, SESSION, snap({ snapshotId: "s2", requestId: "r2" }), TEXT);
      await until(() => socket.combined().length === 2, "the second send");
      const { receipt, message } = await host.command(socket.combined()[1]!);
      expect(receipt).toMatchObject({ status: 200, requestId: "r2" });
      host.accept(message!);
      socket.deliver(receipt);
      socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r2" });
      await quiet();
      expect(drafts().sends.r2).toMatchObject({ state: "accepted" });
      expect(rows(ui)).toEqual([["user", TEXT]]);
    });

    test("an ordinary 503 is still a save to try again, with its message", async () => {
      const host = snapshotHost();
      const { socket, drafts, id } = await sent(host);
      const draftId = id();
      socket.deliver({
        ...refusal(draftId),
        error: { error: "DRAFTS_UNAVAILABLE", message: "Busy." },
      });
      expect(drafts().drafts[draftId]!.snapshots).toMatchObject([
        { state: "dispatched", dispatch: "due" },
      ]);
      await until(() => socket.combined().length === 2, "RETRIED", 10_000);
      expect(socket.combined()[1]!.message.requestId).toBe("r1");
    });
  });

  test("text typed while the send is out stays, and is saved after the message is accepted", async () => {
    const host = snapshotHost();
    const { socket, drafts, id, frame } = await sent(host);
    drafts().edit(id(), SESSION, { text: "Then rest." });
    const { receipt, message } = await host.command(frame);
    socket.deliver(receipt);
    expect(drafts().drafts[id()]!.text).toBe("Then rest.");
    expect(drafts().drafts[id()]!.host!.edit).not.toBe(drafts().drafts[id()]!.edit);
    host.accept(message!);
    socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
    await until(() => host.rows.get(id())?.text === "Then rest.", "the edit is saved");
    expect(host.saves.map((s) => s.status)).toEqual([200, 200]);
    expect(drafts().drafts[id()]!.conflict).toBeNull();
    expect(socket.combined()).toHaveLength(1);
    expect(socket.messages()).toEqual([]);
  });

  test("an acceptance whose save receipt is still out frees a draft that stays for its other message", async () => {
    const host = snapshotHost();
    host.seed("draft-ithaca", [
      { snapshotId: "kept", requestId: "r0", text: "Moly for Circe.", state: "returned" },
    ]);
    const page = boot(host, COMBINED);
    await until(() => page.id() === "draft-ithaca", "restored");
    page
      .drafts()
      .createSnapshot(page.id(), SESSION, snap({ snapshotId: "s1", requestId: "r1" }), "");
    await until(() => page.socket.combined().length === 1, "the combined send");
    const { receipt, message } = await host.command(page.socket.combined()[0]!);
    host.accept(message!);
    page.socket.deliver({
      type: "session_info",
      sessionId: SESSION,
      isNew: false,
      requestId: "r1",
    });
    page.drafts().edit("draft-ithaca", SESSION, { text: "Then rest." });
    await until(() => host.rows.get("draft-ithaca")!.text === "Then rest.", "the edit is saved");
    page.socket.deliver(receipt);
    await quiet();
    expect(host.saves.map((s) => s.status)).toEqual([200, 200]);
    expect(page.drafts().drafts["draft-ithaca"]!.host!.revision).toBe(
      host.rows.get("draft-ithaca")!.revision,
    );
    expect(page.drafts().drafts["draft-ithaca"]!.conflict).toBeNull();
  });

  for (const bodies of [false, true])
    test(`text typed after a lost combined send is saved over it, never a conflict with itself${bodies ? ", when the list has its body" : ""}`, async () => {
      const host = snapshotHost();
      const listed = bodies ? withBodies(host) : undefined;
      const { socket, drafts, id, frame } = await sent(host);
      const draftId = id();
      await host.command(frame);
      drafts().edit(draftId, SESSION, { text: "Then rest." });
      const next = await reconnect(socket);
      await until(() => host.rows.get(draftId)?.text === "Then rest.", "the edit is saved");
      expect(drafts().drafts[draftId]!.conflict).toBeNull();
      expect(host.saves.map((s) => s.status)).toEqual([200, 200]);
      expect(host.snapshotsOf(draftId).map((s) => s.requestId)).toEqual(["r1"]);
      await quiet();
      if (listed) expect(listed()).toBeGreaterThan(0);
      expect(next.combined()).toEqual([]);
      expect(next.messages()).toEqual([]);
    });

  test("a combined send accepted while its answers were lost is not sent again, nor saved again and again", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, id, frame } = await sent(host);
    const { message } = await host.command(frame);
    expect(host.accept(message!)).toBe("consumed");
    const next = await reconnect(socket);
    await until(
      () => draftSnapshots(drafts().drafts[id()])[0]?.gone !== undefined,
      "the page knows its draft is gone",
      15_000,
    );
    await quiet();
    expect(puts(host)).toHaveLength(1);
    expect(host.saves).toHaveLength(1);
    expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
    expect(next.combined()).toEqual([]);
    expect(next.messages()).toEqual([]);
    expect(ui.connection.drafts.resendSnapshot("r1")).toBe(true);
    await until(() => next.combined().length === 1, "Send again");
    const again = next.combined()[0]!;
    expect(again.message.requestId).not.toBe("r1");
    expect(again.draftId).not.toBe(frame.draftId);
    expect((await host.command(again)).receipt.status).toBe(200);
  });

  test("a full chat gives the text back, and the message was never sent", async () => {
    const host = snapshotHost({ limit: 1 });
    host.seed("draft-other-device", [
      { snapshotId: "o1", requestId: "ro1", text: "Oar", state: "returned" },
    ]);
    const { ui, socket, drafts, id, frame } = await sent(host);
    const { receipt, message } = await host.command(frame);
    expect(message).toBeNull();
    socket.deliver(receipt);
    await until(() => drafts().outgoingFull !== null, "the chat is full");
    expect(drafts().drafts[id()]!.text).toBe(TEXT);
    expect(drafts().sends.r1).toBeUndefined();
    expect(rows(ui)).toEqual([]);
    expect(ui.stores.chat.getState().buffers[SESSION]!.isStreaming).toBe(false);
    await quiet();
    expect(socket.combined()).toHaveLength(1);
    expect(socket.messages()).toEqual([]);
  });

  test.each([false, true])(
    "a conflict keeps both versions and sends nothing (host's draft left out: %p)",
    async (currentOmitted) => {
      const host = snapshotHost();
      const page = boot(host, COMBINED);
      page.drafts().edit(page.id(), SESSION, { text: "Row" });
      await until(() => !!page.drafts().drafts[page.id()]?.host, "stored");
      const draftId = page.id();
      // Another device writes, with a picture.
      const image = {
        attachmentId: "a-harbour",
        mime: "image/png" as const,
        bytes: btoa("\u0089PNG harbour"),
        name: null,
      };
      const theirs = { ...host.rows.get(draftId)!, text: "Turn back", attachments: [image] };
      host.rows.set(draftId, { ...theirs, revision: 2 });
      send(page);
      await until(() => page.socket.combined().length === 1, "the combined send");
      const { receipt } = await host.command(page.socket.combined()[0]!);
      expect(receipt).toMatchObject({ status: 409, error: { error: "DRAFT_CONFLICT" } });
      const reads = host.calls.filter((c) => c === `GET /api/drafts/${draftId}`).length;
      const { current: _current, ...error } = receipt.error!;
      page.socket.deliver(currentOmitted ? { ...receipt, error, currentOmitted } : receipt);
      await until(() => !!page.drafts().drafts[draftId]?.conflict, "the conflict is shown");
      expect(page.drafts().drafts[draftId]!.conflict).toMatchObject({
        other: { revision: 2, text: "Turn back", attachments: [image] },
      });
      expect(host.calls.filter((c) => c === `GET /api/drafts/${draftId}`).length - reads).toBe(
        currentOmitted ? 1 : 0,
      );
      expect(draftSnapshots(page.drafts().drafts[draftId]).map((s) => s.text)).toEqual([TEXT]);
      expect(page.drafts().sends.r1).toBeUndefined();
      expect(rows(page.ui)).toEqual([]);
      await quiet();
      expect(page.socket.combined()).toHaveLength(1);
      expect(page.socket.messages()).toEqual([]);
      expect(host.rows.get(draftId)!.text).toBe("Turn back");
    },
  );

  test.each(["stored", "never arrived"])(
    "the socket goes before any answer, the save %s: it is confirmed by itself, and the message waits for the reader",
    async (what) => {
      const host = snapshotHost();
      const { ui, socket, drafts, id, frame } = await sent(host);
      const draftId = id();
      if (what === "stored") await host.command(frame);
      socket.close();
      expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
      const next = await reconnect(socket);
      await until(() => drafts().drafts[draftId]?.host?.revision === 1, "the save is confirmed");
      await quiet();
      // The same save, by its own key: stored once, whichever way it went.
      expect(puts(host)).toHaveLength(1);
      expect(host.saves.filter((s) => s.status === 200)).toHaveLength(1);
      expect(host.snapshotsOf(draftId).map((s) => [s.requestId, s.state])).toEqual([
        ["r1", "dispatched"],
      ]);
      expect(next.combined()).toEqual([]);
      expect(next.messages()).toEqual([]);
      expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
      expect(rows(ui)).toEqual([]);
      // The reader decides: once, under a new request.
      expect(ui.connection.drafts.resendSnapshot("r1")).toBe(true);
      await until(() => next.combined().length === 1, "Send again");
      await quiet();
      expect(next.combined()).toHaveLength(1);
      expect(next.messages()).toEqual([]);
      expect(next.combined()[0]!.message.requestId).not.toBe("r1");
    },
  );

  test("a frame the host dropped without naming it is not sent again by itself", async () => {
    const host = snapshotHost();
    const { socket, drafts, id } = await sent(host);
    socket.deliver({ type: "error", code: "RATE_LIMITED", message: "Too many frames; slow down." });
    expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
    await until(() => host.snapshotsOf(id()).length === 1, "its save is stored on its own");
    await quiet();
    expect(socket.combined()).toHaveLength(1);
    expect(socket.messages()).toEqual([]);
    expect(puts(host)).toHaveLength(1);
  });

  test("a host that had the command before leaves the message unconfirmed", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, frame } = await sent(host);
    await host.command(frame);
    const { receipt } = await host.command(frame);
    expect(receipt.repeated).toBe(true);
    socket.deliver(receipt);
    await quiet();
    expect(drafts().sends.r1).toMatchObject({ state: "unconfirmed" });
    expect(rows(ui)).toEqual([]);
    expect(socket.combined()).toHaveLength(1);
    expect(socket.messages()).toEqual([]);
    expect(puts(host)).toEqual([]);
  });

  test("a message refused after its save comes back from the saved snapshot", async () => {
    const host = snapshotHost();
    const { ui, socket, drafts, id, frame } = await sent(host);
    const { receipt } = await host.command(frame);
    socket.deliver(receipt);
    socket.deliver({
      type: "error",
      code: "SESSION_LIMIT",
      message: "Too many chats run.",
      sessionId: SESSION,
      requestId: "r1",
    });
    await until(
      () => draftSnapshots(drafts().drafts[id()])[0]?.state === "returned",
      "the message is returned",
    );
    expect(draftSnapshots(drafts().drafts[id()])[0]!.text).toBe(TEXT);
    await quiet();
    expect(rows(ui)).toEqual([]);
    expect(socket.combined()).toHaveLength(1);
    expect(socket.messages()).toEqual([]);
  });

  /**
   * A host, and `lose`: from then on no save gets an answer, though the host
   * stores the first one if `stored`. The page sees `at` (0: nothing). `find`
   * ends it, after the refusals in `then`.
   */
  function losing() {
    const host = snapshotHost();
    const plain = host.request;
    let losses: { stored: boolean; at: number } | null = null;
    let refusals: number[] = [];
    let lost = 0;
    host.request = async (url, init) => {
      if (init?.method !== "PUT") return plain(url, init);
      if (!losses) {
        const status = refusals.shift();
        return status ? Response.json({}, { status }) : plain(url, init);
      }
      const { stored, at } = losses;
      if (stored && lost === 0) await plain(url, init);
      lost++;
      if (at === 0) throw new TypeError("Failed to fetch");
      return Response.json({}, { status: at });
    };
    return {
      host,
      plain,
      lose(stored: boolean, at = 0) {
        losses = { stored, at };
      },
      isLost: () => until(() => lost > 0, "a save without an answer"),
      find(then: number[] = []) {
        losses = null;
        refusals = then;
      },
    };
  }
  /** The host does what the page asks of it from here on, once each; how many messages it ran. */
  function serve(host: SnapshotHost, socket: FixtureSocket) {
    const ran: (string | undefined)[] = [];
    let commands = 0;
    let messages = 0;
    const accept = (message: Parameters<SnapshotHost["accept"]>[0]) => {
      ran.push(message.requestId);
      host.accept(message);
      socket.deliver({
        type: "session_info",
        sessionId: SESSION,
        isNew: false,
        requestId: message.requestId,
      });
    };
    const plain = socket.send.bind(socket);
    socket.send = (raw) => {
      plain(raw);
      const combined = socket.combined()[commands];
      if (combined) {
        commands++;
        void host.command(combined).then(({ receipt, message }) => {
          socket.deliver(receipt);
          if (message) accept(message);
        });
      }
      const message = socket.messages()[messages];
      if (message) {
        messages++;
        queueMicrotask(() => accept(message));
      }
    };
    return ran;
  }
  async function away(host: SnapshotHost, hello: Record<string, unknown>) {
    const page = boot(host, hello);
    await until(() => page.drafts().snapshotsOn, "the host's hello");
    page.socket.close();
    return page;
  }
  async function back(host: SnapshotHost, hello: Record<string, unknown>, before: FixtureSocket) {
    await until(() => FixtureSocket.last !== before, "the page reconnects");
    const next = FixtureSocket.last!;
    next.open();
    const ran = serve(host, next);
    next.deliver(hello);
    next.deliver({ type: "session_history", sessionId: SESSION, messages: [] });
    next.deliver({ type: "status", sessionId: SESSION, status: "idle" });
    return { next, ran };
  }

  for (const [kind, hello] of [
    ["one frame", COMBINED],
    ["two steps", HELLO],
  ] as const)
    describe(`a save by PUT whose answer was lost, on a host that takes ${kind}`, () => {
      test.each([
        ["stored", true, 0, []],
        ["never arrived", false, 0, []],
        ["stored behind a proxy that gave up", true, 502, []],
        ["never arrived behind a proxy that gave up", false, 502, []],
        ["stored, its retry turned away", true, 0, [503]],
        ["stored, its retry held back", true, 0, [429]],
      ] as const)("a message sent while away goes once: %s", async (_what, stored, at, then) => {
        const { host, lose, isLost, find } = losing();
        const page = await away(host, hello);
        lose(stored, at);
        send(page);
        const draftId = page.id();
        await isLost();
        find([...then]);
        const { next, ran } = await back(host, hello, page.socket);
        await until(() => ran.length > 0, "the message runs", 15_000);
        await quiet();
        expect(ran).toEqual(["r1"]);
        // Its save had gone: two steps, whatever the host takes.
        expect(next.combined()).toEqual([]);
        expect(next.messages()).toHaveLength(1);
        expect(host.saves.map((s) => s.status)).toEqual([200]);
        expect(page.drafts().sends.r1).toMatchObject({ state: "accepted" });
        expect(page.drafts().drafts[draftId]?.conflict ?? null).toBeNull();
      });

      test.each([true, false])(
        "text typed after it is saved over it, and the message still goes once (stored: %p)",
        async (stored) => {
          const { host, lose, isLost, find } = losing();
          const page = await away(host, hello);
          lose(stored, 0);
          send(page);
          await isLost();
          page.drafts().edit(page.id(), SESSION, { text: "Then rest." });
          find();
          const { ran } = await back(host, hello, page.socket);
          await until(() => ran.length > 0, "the message runs", 15_000);
          await until(
            () => [...host.rows.values()].some((r) => !r.deleted && r.text === "Then rest."),
            "the edit is saved",
          );
          await quiet();
          expect(ran).toEqual(["r1"]);
          expect(page.drafts().drafts[page.id()]).toMatchObject({
            text: "Then rest.",
            conflict: null,
          });
        },
      );

      // The next login is another account's, or a new sign-in to the same one.
      test.each([
        ["another account", "typed here"],
        ["another account", "taken from the device"],
        ["the same account", "typed here"],
        ["the same account", "taken from the device"],
      ])(
        "text whose save was lost before a login of %s is no conflict when it is back, %s",
        async (kind, from) => {
          const { host, lose, isLost, find } = losing();
          const same = kind === "the same account";
          let name = "odysseus";
          let probes = 0;
          const request = host.request;
          host.request = async (url, init) => {
            const { pathname } = new URL(url, "http://fixture.invalid");
            if (pathname.endsWith("/vpn-check")) {
              probes++;
              return Response.json({ ok: true, accountKey: `${same ? "odysseus" : name}-account` });
            }
            if (name === "circe" && !same && pathname.endsWith("/drafts"))
              return Response.json({ drafts: [] });
            return request(url, init);
          };
          const greet = (next: string) => {
            name = next;
            page.socket.deliver({ ...hello, principalKey: next });
          };
          const page = boot(host, { ...hello, principalKey: name });
          page.ui.stores.connection.getState().setVpnStatus("connected", "odysseus-account");
          await until(() => page.drafts().snapshotsOn, "the host's hello");
          // Such a draft counts as a new version each time it comes into view.
          if (from === "taken from the device")
            page.drafts().adoptDeviceRecord({
              draftId: page.id(),
              sessionId: null,
              text: "",
              editedAt: 1,
              attachments: [],
              host: null,
            });
          lose(true, 0);
          page.drafts().edit(page.id(), null, { text: "Row" });
          await isLost();
          const draftId = page.id();
          // Typed after the save the host kept, so its copy is not all of it.
          page.drafts().edit(draftId, null, { text: "Row home" });
          greet("circe");
          await until(() => probes > 0, "circe's account is asked for");
          find();
          if (!same) {
            await quiet();
            expect(page.drafts().drafts[draftId], "kept from another account").toBeUndefined();
            greet("odysseus");
          }
          await until(
            () => host.rows.get(draftId)?.text === "Row home",
            "the edit is saved over the lost one",
          );
          await quiet();
          expect(page.drafts().drafts[draftId]).toMatchObject({ text: "Row home", conflict: null });
          expect(Object.values(page.drafts().drafts).map((d) => d.text)).toEqual(["Row home"]);
          expect(host.saves.map((save) => save.status)).toEqual([200, 200]);
        },
      );

      test("a message sent after an unanswered save of the text goes once", async () => {
        const { host, lose, isLost, find } = losing();
        const page = boot(host, hello);
        const ran = serve(host, page.socket);
        await until(() => page.drafts().snapshotsOn, "the host's hello");
        lose(true, 0);
        page.drafts().edit(page.id(), SESSION, { text: "Row" });
        const draftId = page.id();
        await isLost();
        find();
        send(page);
        await until(() => ran.length > 0, "the message runs", 15_000);
        await quiet();
        expect(ran).toEqual(["r1"]);
        expect(page.drafts().drafts[draftId]?.conflict ?? null).toBeNull();
      });

      test("a message taken back meanwhile is never sent, and the draft is no conflict", async () => {
        const { host, lose, isLost, find } = losing();
        const page = await away(host, hello);
        lose(true, 0);
        send(page, { state: "held", dispatch: undefined });
        const draftId = page.id();
        await isLost();
        page.drafts().patchSnapshot(draftId, "s1", { state: "returned" });
        find();
        const { ran } = await back(host, hello, page.socket);
        await until(
          () => host.snapshotsOf(draftId).some((s) => s.state === "returned"),
          "it is returned on the host",
        );
        await quiet();
        expect(ran).toEqual([]);
        expect(page.drafts().editSnapshot(draftId, "s1")).toBe(true);
        await until(() => host.rows.get(draftId)!.text === TEXT, "its text is saved");
        await quiet();
        expect(page.drafts().drafts[draftId]).toMatchObject({ text: TEXT, conflict: null });
        expect(host.snapshotsOf(draftId)).toEqual([]);
        expect(ran).toEqual([]);
      });

      test("another device's change since is a conflict, and nothing is sent", async () => {
        const { host, lose, isLost, find, plain } = losing();
        const page = await away(host, hello);
        lose(false, 0);
        send(page);
        const draftId = page.id();
        await isLost();
        await plain(`/drafts/${draftId}`, {
          method: "PUT",
          headers: { "if-match": "0", "idempotency-key": "circe" },
          body: JSON.stringify({ sessionId: SESSION, text: "Turn back", attachmentIds: [] }),
        });
        find();
        const { ran } = await back(host, hello, page.socket);
        await until(() => !!page.drafts().drafts[draftId]?.conflict, "the conflict is shown");
        await quiet();
        expect(ran).toEqual([]);
        expect(page.drafts().drafts[draftId]!.conflict).toMatchObject({
          other: { text: "Turn back" },
        });
        expect(draftSnapshots(page.drafts().drafts[draftId]).map((s) => s.text)).toEqual([TEXT]);
      });

      test("a stored draft emptied after its lost save is deleted, not a conflict", async () => {
        const { host, lose, isLost, find } = losing();
        const page = boot(host, hello);
        await until(() => page.drafts().snapshotsOn, "the host's hello");
        page.drafts().edit(page.id(), SESSION, { text: "Row" });
        const draftId = page.id();
        await until(() => !!page.drafts().drafts[draftId]?.host, "stored");
        lose(true, 0);
        page.drafts().edit(draftId, SESSION, { text: "Row on" });
        await isLost();
        find();
        page.drafts().edit(draftId, SESSION, { text: "" });
        await until(() => host.rows.get(draftId)!.deleted === true, "deleted", 15_000);
        expect(page.drafts().drafts[draftId]?.conflict ?? null).toBeNull();
      });

      test("the device's own version, opened over a lost save, is what is saved", async () => {
        const { host, lose, isLost, find } = losing();
        const page = boot(host, hello);
        await until(() => page.drafts().snapshotsOn, "the host's hello");
        lose(false, 0);
        page.drafts().edit(page.id(), SESSION, { text: "Row" });
        const draftId = page.id();
        const lost = page.drafts().drafts[draftId]!;
        await isLost();
        page.drafts().adoptDeviceRecord({
          draftId,
          sessionId: SESSION,
          editedAt: lost.editedAt,
          text: "Row south",
          attachments: [],
          host: null,
        });
        // Its edits are counted afresh, so the lost save would pass for this version's own.
        expect(page.drafts().drafts[draftId]!.edit).toBe(lost.edit);
        find();
        await until(() => host.rows.get(draftId)?.text === "Row south", "it is saved", 15_000);
        await quiet();
        expect(page.drafts().drafts[draftId]).toMatchObject({ text: "Row south", conflict: null });
      });
    });

  test("two messages due together are saved together and sent one by one, in order", async () => {
    const host = snapshotHost();
    const page = boot(host, COMBINED);
    send(page);
    send(page, { snapshotId: "s2", requestId: "r2", text: "Then the rocks." });
    await until(() => page.socket.messages().length === 2, "both are sent");
    expect(page.socket.combined()).toEqual([]);
    expect(page.socket.messages().map((m) => m.requestId)).toEqual(["r1", "r2"]);
    expect(host.saves).toHaveLength(1);
  });

  test("a first message carries its new chat's correlation, and binds to the chat it started", async () => {
    const host = snapshotHost();
    const page = boot(host, COMBINED);
    page.ui.stores.chat.getState().setActiveSession(null);
    const drafts = page.drafts();
    const draftId = drafts.idFor(null);
    const first = snap({ snapshotId: "s1", requestId: "r1" });
    const { sessionId: _sessionId, ...message } = first.message!;
    drafts.createSnapshot(draftId, null, { ...first, message }, "");
    await until(() => page.socket.combined().length === 1, "the combined send");
    const frame = page.socket.combined()[0]!;
    expect(frame.message.sessionId).toBeUndefined();
    expect(frame.save.sessionId).toBeNull();
    expect(frame.message.draftId).toBeString();
    expect(page.ui.stores.chat.getState().pendingDraftId).toBe(frame.message.draftId!);
    const result = await host.command(frame);
    page.socket.deliver(result.receipt);
    host.accept(result.message!, "voyage-new");
    page.socket.deliver({
      type: "session_info",
      sessionId: "voyage-new",
      isNew: true,
      requestId: "r1",
      draftId: frame.message.draftId,
    });
    await until(
      () => page.ui.stores.chat.getState().activeSessionId === "voyage-new",
      "the new chat opens",
    );
    expect(rows(page.ui, "voyage-new")).toEqual([["user", TEXT]]);
  });

  test("a refused first message leaves no chat waiting", async () => {
    const host = snapshotHost({ limit: 0 });
    const page = boot(host, COMBINED);
    page.ui.stores.chat.getState().setActiveSession(null);
    const draftId = page.drafts().idFor(null);
    const first = snap({ snapshotId: "s1", requestId: "r1" });
    const { sessionId: _sessionId, ...message } = first.message!;
    page.drafts().createSnapshot(draftId, null, { ...first, message }, "");
    await until(() => page.socket.combined().length === 1, "the combined send");
    page.socket.deliver((await host.command(page.socket.combined()[0]!)).receipt);
    await until(() => page.drafts().outgoingFull !== null, "refused");
    const chat = page.ui.stores.chat.getState();
    expect(chat.pendingDraftId).toBeNull();
    expect(chat.draft?.messages ?? []).toEqual([]);
    expect(chat.draft?.isStreaming ?? false).toBe(false);
  });

  test("a host without the capability gets the save, then the message", async () => {
    const host = snapshotHost();
    const page = boot(host);
    send(page);
    await until(() => page.socket.messages().length === 1, "the message is sent");
    expect(page.socket.combined()).toEqual([]);
    expect(puts(host)).toHaveLength(1);
    expect(page.socket.messages()[0]!.draftRef).toEqual({ draftId: page.id(), revision: 1 });
  });

  test("a command too large for one frame goes in two steps", async () => {
    const host = snapshotHost();
    const page = boot(host, COMBINED);
    // Three bytes each: the count is of bytes, not of characters.
    const text = "\u20ac".repeat(2_100_000);
    send(page, { text });
    await until(() => page.socket.messages().length === 1, "the message is sent");
    expect(page.socket.combined()).toEqual([]);
    expect(host.saves).toHaveLength(1);
    expect(page.socket.messages()[0]!.text).toHaveLength(text.length);
  });

  test("nothing is sent before the host's first frame; its hello then decides how", async () => {
    for (const hello of [COMBINED, HELLO]) {
      const host = snapshotHost();
      const page = boot(host, hello);
      page.socket.close();
      const socket = await (async () => {
        await until(() => FixtureSocket.last !== page.socket, "the page reconnects");
        return FixtureSocket.last!;
      })();
      socket.open();
      send(page);
      await until(() => host.saves.length === 1, "its save is stored");
      await quiet();
      expect(socket.combined()).toEqual([]);
      expect(socket.messages()).toEqual([]);
      socket.deliver(hello);
      socket.deliver({ type: "session_history", sessionId: SESSION, messages: [] });
      socket.deliver({ type: "status", sessionId: SESSION, status: "idle" });
      await until(() => socket.messages().length === 1, "the waiting message is sent");
      // Its save went over HTTP meanwhile, so it leaves from that revision.
      expect(socket.messages()[0]).toMatchObject({ requestId: "r1", draftRef: { revision: 1 } });
      socket.deliver({ type: "session_info", sessionId: SESSION, isNew: false, requestId: "r1" });
      send(page, { snapshotId: "s2", requestId: "r2", text: "Then the rocks." });
      const combined = hello === COMBINED;
      await until(
        () => socket.combined().length + socket.messages().length === 2,
        "the next message is sent",
      );
      await quiet();
      expect([socket.combined().length, socket.messages().length]).toEqual(
        combined ? [1, 1] : [0, 2],
      );
      page.ui.dispose();
    }
  });
});

describe.each([
  ["in one frame", true],
  ["in two steps", false],
] as const)("a message goes to the chat of its draft, %s (#6269)", (_name, combined) => {
  const HOST = {
    ...HELLO,
    capabilities: { ...HELLO.capabilities, ...(combined ? { draftSaveAndSend: true } : {}) },
  };
  const NEW = "voyage-new";
  /** A message as Send makes it in a chat that has no id yet. */
  function unnamed(over: Parameters<typeof snap>[0]): ComposerSnapshot {
    const s = snap(over);
    const { sessionId: _none, ...message } = s.message!;
    return { ...s, message };
  }
  const waiting = () =>
    unnamed({
      snapshotId: "sB",
      requestId: "rB",
      text: "With the chart.",
      state: "held",
      dispatch: undefined,
      uploads: ["q1"],
    });
  type Page = ReturnType<typeof boot>;
  const sends = (page: Page) =>
    combined ? page.socket.combined().map((f) => f.message) : page.socket.messages();
  /** The host takes the `n`th send: its save if that comes with it, and the message it may start. */
  async function taken(host: SnapshotHost, page: Page, n: number) {
    await until(() => sends(page).length > n, `send ${n}`);
    if (!combined) return page.socket.messages()[n]!;
    const { receipt, message } = await host.command(page.socket.combined()[n]!);
    page.socket.deliver(receipt);
    expect(receipt.status, JSON.stringify(receipt.error)).toBe(200);
    return message!;
  }
  /** The host starts the message's turn, in the chat it names or in a new one. */
  function start(host: SnapshotHost, page: Page, message: Awaited<ReturnType<typeof taken>>) {
    const sessionId = message.sessionId ?? NEW;
    host.accept(message, sessionId);
    page.socket.deliver({
      type: "session_info",
      sessionId,
      isNew: !message.sessionId,
      requestId: message.requestId,
      ...(message.draftId ? { draftId: message.draftId } : {}),
    });
    return sessionId;
  }
  const stored = (host: SnapshotHost, page: Page, id: string) => {
    const fileId = host.storeFile(id, "chart.txt");
    page.drafts().snapshotStored(id, "sB", "q1", { ...host.files.get(fileId)! } as never);
    return fileId;
  };
  /** A new chat with B held on its file, and A sent from it. */
  async function held() {
    const host = snapshotHost();
    const page = boot(host, HOST);
    page.ui.stores.chat.getState().setActiveSession(null);
    const id = page.drafts().idFor(null);
    page.drafts().createSnapshot(id, null, waiting(), "");
    await until(() => host.snapshotsOf(id).length === 1, "B is saved, held");
    page.drafts().createSnapshot(id, null, unnamed({ snapshotId: "sA", requestId: "rA" }), "");
    return { host, page, id, first: await taken(host, page, 0) };
  }

  test("held on a file until after the chat has its id", async () => {
    const { host, page, id, first } = await held();
    expect(first.sessionId).toBeUndefined();
    expect(start(host, page, first)).toBe(NEW);
    await until(() => host.rows.get(id)!.sessionId === NEW, "the draft is bound");
    const fileId = stored(host, page, id);
    const second = await taken(host, page, 1);
    expect(second).toMatchObject({
      requestId: "rB",
      sessionId: NEW,
      attachmentRefs: [{ kind: "attachment", fileId }],
    });
    expect(second.draftId, "no new chat is waited for").toBeUndefined();
    start(host, page, second);
    await until(() => draftSnapshots(page.drafts().drafts[id]).length === 0, "nothing is left");
    expect(sends(page)).toHaveLength(2);
    expect(host.saves.filter((s) => s.status !== 200)).toEqual([]);
  });

  test("its file stored, and text typed, while the first message has no answer yet", async () => {
    const { host, page, id, first } = await held();
    stored(host, page, id);
    page.drafts().edit(id, null, { text: "Then rest." });
    for (let i = 0; i < 20; i++) await Bun.sleep(1);
    expect(sends(page), "it waits for the chat").toHaveLength(1);
    start(host, page, first);
    const second = await taken(host, page, 1);
    expect(second).toMatchObject({ requestId: "rB", sessionId: NEW, text: "With the chart." });
    expect(host.rows.get(id)!.sessionId).toBe(NEW);
    start(host, page, second);
    await until(() => host.rows.get(id)?.text === "Then rest.", "the text is saved there");
    expect(host.rows.get(id)!.sessionId).toBe(NEW);
    expect(sends(page)).toHaveLength(2);
  });

  /** The socket goes, and the next one is greeted as the first was. */
  async function reconnect(page: Page) {
    const old = page.socket;
    old.close();
    await until(() => FixtureSocket.last !== old, "the page reconnects");
    page.socket = FixtureSocket.last!;
    page.socket.open();
    page.socket.deliver(HOST);
  }

  test.each(["", "Then rest."])(
    "its file saved after the connection was lost, before the first message is accepted (typed: %p)",
    async (typed) => {
      const { host, page, id, first } = await held();
      await reconnect(page);
      expect(page.drafts().sends.rA?.state).toBe("unconfirmed");
      if (typed) page.drafts().edit(id, null, { text: typed });
      stored(host, page, id);
      // The host's revision is no longer the one the first message names.
      await until(() => host.snapshotsOf(id).some((s) => s.fileIds.length === 1), "the file saved");
      for (let i = 0; i < 20; i++) await Bun.sleep(1);
      expect(sends(page), "it waits for the chat").toHaveLength(0);
      start(host, page, first);
      const second = await taken(host, page, 0);
      expect(second).toMatchObject({ requestId: "rB", sessionId: NEW });
      expect(host.rows.get(id)).toMatchObject({ sessionId: NEW, text: typed });
      start(host, page, second);
      await until(() => draftSnapshots(page.drafts().drafts[id]).length === 0, "nothing is left");
      expect(sends(page)).toHaveLength(1);
    },
  );

  test("when the first message, never confirmed, is sent again: one starts the chat, the other follows", async () => {
    const { host, page, id } = await held();
    await reconnect(page);
    stored(host, page, id);
    await until(() => host.snapshotsOf(id).some((s) => s.fileIds.length === 1), "the file saved");
    expect(page.ui.connection.drafts.resendSnapshot("rA")).toBe(true);
    // Both are due in one save, so each leaves on its own, whatever the host can do.
    await until(() => page.socket.messages().length === 1, "one of them");
    for (let i = 0; i < 20; i++) await Bun.sleep(1);
    expect(page.socket.messages(), "the other waits for the chat").toHaveLength(1);
    const one = page.socket.messages()[0]!;
    expect(one.sessionId).toBeUndefined();
    start(host, page, one);
    await until(() => page.socket.messages().length + page.socket.combined().length === 2, "both");
    const two = page.socket.messages()[1] ?? (await taken(host, page, 0));
    expect(two.sessionId).toBe(NEW);
    expect([one.text, two.text].sort()).toEqual(["Row past the Sirens.", "With the chart."]);
    start(host, page, two);
    await until(() => draftSnapshots(page.drafts().drafts[id]).length === 0, "nothing is left");
    expect(host.saves.filter((s) => s.status !== 200)).toEqual([]);
  });

  test("starts the chat itself when the first message turns out never accepted", async () => {
    const { host, page, id } = await held();
    await reconnect(page);
    stored(host, page, id);
    await until(() => host.snapshotsOf(id).some((s) => s.fileIds.length === 1), "the file saved");
    page.socket.deliver({
      type: "error",
      code: "TURN_FAILED",
      message: "Refused.",
      requestId: "rA",
    });
    const only = await taken(host, page, 0);
    expect(only.requestId).toBe("rB");
    expect(only.sessionId).toBeUndefined();
    expect(sends(page)).toHaveLength(1);
  });

  test("the first message of a new chat, never confirmed, sent again by itself", async () => {
    const host = snapshotHost();
    const page = boot(host, HOST);
    page.ui.stores.chat.getState().setActiveSession(null);
    const id = page.drafts().idFor(null);
    page.drafts().createSnapshot(id, null, unnamed({ snapshotId: "sA", requestId: "rA" }), "");
    await taken(host, page, 0);
    await reconnect(page);
    expect(page.ui.connection.drafts.resendSnapshot("rA")).toBe(true);
    const again = await taken(host, page, 0);
    expect(again.sessionId).toBeUndefined();
    expect(start(host, page, again)).toBe(NEW);
    expect(page.ui.stores.chat.getState().activeSessionId).toBe(NEW);
    expect(
      page.ui.stores.chat
        .getState()
        .buffers[NEW]!.messages.filter((m) => m.role === "user")
        .map((m) => m.requestId),
    ).toEqual([again.requestId]);
  });

  test("two messages written in a new chat while disconnected: the second leaves from the revision the first one's acceptance made", async () => {
    const host = snapshotHost();
    const page = boot(host, HOST);
    page.ui.stores.chat.getState().setActiveSession(null);
    const id = page.drafts().idFor(null);
    page.socket.close();
    page.drafts().createSnapshot(id, null, unnamed({ snapshotId: "sA", requestId: "rA" }), "");
    await until(() => host.snapshotsOf(id).length === 1, "the first is saved");
    const second = unnamed({ snapshotId: "sB", requestId: "rB", text: "With the chart." });
    page.drafts().createSnapshot(id, null, second, "");
    await until(() => host.snapshotsOf(id).length === 2, "the second is saved");
    await reconnect(page);
    await until(() => page.socket.messages().length === 1, "the first is sent");
    const saved = host.saves.length;
    start(host, page, page.socket.messages()[0]!);
    await until(() => page.socket.messages().length === 2, "the second is sent");
    expect(page.socket.messages()[1]).toMatchObject({
      requestId: "rB",
      sessionId: NEW,
      // The one its acceptance of the first made, by the page's own count: no save made it (#6813).
      draftRef: { draftId: id, revision: saved + 1 },
    });
    expect(host.saves).toHaveLength(saved);
    expect(page.socket.combined()).toEqual([]);
  });

  test("the message after a first one the host refused", async () => {
    const host = snapshotHost();
    const page = boot(host, HOST);
    page.ui.stores.chat.getState().setActiveSession(null);
    const id = page.drafts().idFor(null);
    page.drafts().createSnapshot(id, null, unnamed({ snapshotId: "sA", requestId: "rA" }), "");
    await taken(host, page, 0);
    page.socket.deliver({
      type: "error",
      code: "TURN_FAILED",
      message: "Refused.",
      requestId: "rA",
    });
    await until(() => page.drafts().sends.rA?.state === "refused", "refused");
    page.drafts().createSnapshot(id, null, unnamed({ snapshotId: "sC", requestId: "rC" }), "");
    expect(await taken(host, page, 1)).toMatchObject({ requestId: "rC" });
  });

  test("Send again of one whose answer was lost", async () => {
    const { host, page, id, first } = await held();
    start(host, page, first);
    await until(() => host.rows.get(id)!.sessionId === NEW, "the draft is bound");
    stored(host, page, id);
    await taken(host, page, 1);
    await reconnect(page);
    page.socket.deliver({ type: "session_history", sessionId: NEW, messages: [] });
    page.socket.deliver({ type: "status", sessionId: NEW, status: "idle" });
    expect(page.drafts().sends.rB?.state).toBe("unconfirmed");
    expect(page.ui.connection.drafts.resendSnapshot("rB")).toBe(true);
    const again = await taken(host, page, 0);
    expect(again).toMatchObject({ sessionId: NEW, text: "With the chart." });
    expect(again.requestId).not.toBe("rB");
  });

  test("held, when the page was reloaded before the first message is accepted", async () => {
    const { host, id, first } = await held();
    host.storeFile(id, "chart.txt");
    const page = boot(host, HOST);
    page.ui.stores.chat.getState().setActiveSession(null);
    await until(() => draftSnapshots(page.drafts().drafts[id]).length === 2, "restored");
    page.drafts().showNewChat(id);
    expect(page.drafts().sends.rA).toMatchObject({ state: "unconfirmed", draftRef: null });
    start(host, page, first);
    await until(() => host.rows.get(id)!.sessionId === NEW, "the draft is bound");
    page.ui.stores.chat.getState().setActiveSession(NEW);
    page.socket.deliver({ type: "session_history", sessionId: NEW, messages: [] });
    page.ui.connection.drafts.sendPaused(id, "sB");
    expect(await taken(host, page, 0)).toMatchObject({ requestId: "rB", sessionId: NEW });
  });

  test("one that names a chat its draft has left", async () => {
    const host = snapshotHost();
    const page = boot(host, HOST);
    const id = page.id();
    page
      .drafts()
      .createSnapshot(
        id,
        SESSION,
        { ...waiting(), message: snap({ snapshotId: "", requestId: "rB" }).message },
        "",
      );
    await until(() => host.snapshotsOf(id).length === 1, "held");
    // A voice task took the conversation to a chat of its own, and the host moved the draft with it.
    const row = host.rows.get(id)!;
    row.sessionId = NEW;
    row.revision++;
    host.accept(
      {
        type: "chat_message",
        text: "Row on.",
        requestId: "voice",
        draftRef: { draftId: id, revision: 0 },
      },
      NEW,
    );
    page.drafts().associateVoice(id, NEW, "voice", SESSION);
    page.ui.stores.chat.getState().setActiveSession(NEW);
    page.socket.deliver({ type: "session_history", sessionId: NEW, messages: [] });
    await until(() => page.drafts().drafts[id]!.host?.sessionId === NEW, "bound");
    stored(host, page, id);
    expect(await taken(host, page, 0)).toMatchObject({ requestId: "rB", sessionId: NEW });
  });
});

/**
 * A restored message names its originals by id alone. An explicit send reads
 * the host's records and makes the previews again; nothing else ever sends it
 * (#3987). A photo set stands for the images here: its contact sheets are sent
 * as the host stores them, so no browser is needed to make a frame.
 */
describe("sending a restored message with its previews", () => {
  const DRAFT = "draft-ithaca";
  const set = {
    ...photoSetFile(37),
    photoSet: { ...photoSetFile(37).photoSet, sheets: { count: 2, photosPerSheet: 20 } },
  } as AttachmentFile;
  const sheet = (n: number) => ({
    mediaType: "image/jpeg",
    data: btoa(`s${n}!`),
    fileId: SET_ID,
    sheet: n,
  });

  function restored(state: "held" | "dispatched" = "held") {
    const host = snapshotHost();
    const crew = host.storeFile(DRAFT, "crew.txt");
    host.files.set(SET_ID, { ...set, draftId: DRAFT });
    host.seed(
      DRAFT,
      [
        {
          snapshotId: "s1",
          requestId: "r1",
          text: "Read the labels.",
          state,
          fileIds: [crew, SET_ID],
        },
      ],
      SESSION,
      "Written since.",
    );
    const net = {
      /** The next answers to a sheet or a draft read; the fixture host answers once they run out. */
      sheets: [] as Array<() => Response | Promise<Response>>,
      reads: [] as Array<() => Response | Promise<Response>>,
    };
    const request: SnapshotHost["request"] = async (url, init) => {
      const path = new URL(url, "http://fixture.invalid").pathname;
      if (path.includes("/sheets/")) {
        host.calls.push(`GET ${path}`);
        return net.sheets.shift()?.() ?? new Response(`s${path.at(-1)}!`);
      }
      if (path.endsWith(`/drafts/${DRAFT}`) && (init?.method ?? "GET") === "GET") {
        const next = net.reads.shift();
        if (next) return next();
      }
      return host.request(url, init);
    };
    return { host, net, crew, open: () => boot({ ...host, request }) };
  }
  const one = (page: ReturnType<typeof boot>) =>
    draftSnapshots(page.drafts().drafts[DRAFT]).find((s) => s.snapshotId === "s1");
  const settle = async () => {
    for (let i = 0; i < 20; i++) await turn();
  };
  const paused = async (page: ReturnType<typeof boot>) => {
    await until(() => one(page)?.paused === true, "restored, paused");
    await settle();
  };
  const refused = () => Response.json({ error: "INTERNAL", message: "" }, { status: 503 });
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { opened, open };
  };

  test("nothing is read or sent until Send; then its own originals and previews go once", async () => {
    const { host, crew, open } = restored();
    const page = open();
    await paused(page);
    // A reconnect runs the client's send step, as every save does.
    page.ui.stores.connection.setState({ wsStatus: "disconnected" });
    page.ui.stores.connection.setState({ wsStatus: "connected" });
    await settle();
    expect(one(page)!.state, "NO_SEND_BEFORE_TAP").toBe("held");
    expect(page.socket.messages()).toHaveLength(0);
    expect(host.calls.filter((c) => c.includes("/attachments/"))).toEqual([]);
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    await until(() => page.socket.messages().length > 0, "sent");
    await settle();
    expect(page.socket.messages()).toHaveLength(1);
    const message = page.socket.messages()[0]!;
    expect(message).toMatchObject({ requestId: "r1", text: "Read the labels." });
    expect(message.attachmentRefs?.map((r) => r.fileId)).toEqual([crew, SET_ID]);
    expect(message.attachments as unknown, "RESTORED_FRAMES").toEqual([sheet(1), sheet(2)]);
    expect(page.drafts().drafts[DRAFT]!.text, "the composer is not part of it").toBe(
      "Written since.",
    );
  });

  test("Send again of a restored message takes its previews too", async () => {
    const { crew, open } = restored("dispatched");
    const page = open();
    await until(() => page.drafts().sends.r1?.state === "unconfirmed", "unconfirmed");
    expect(page.ui.connection.drafts.resendSnapshot("r1")).toBe(true);
    await until(() => page.socket.messages().length === 1, "sent again");
    const message = page.socket.messages()[0]!;
    expect(message.requestId).not.toBe("r1");
    expect(message.attachmentRefs?.map((r) => r.fileId)).toEqual([crew, SET_ID]);
    expect(message.attachments as unknown).toEqual([sheet(1), sheet(2)]);
  });

  describe("Send again with a missing original", () => {
    const WHY =
      "One of its files is no longer stored here, so it wasn't sent again. Check whether it was sent before.";
    /** The first request, as the host holds it: it left from an earlier revision than the draft has now. */
    const first = (fileIds: string[]) => ({
      type: "chat_message" as const,
      text: "Read the labels.",
      sessionId: SESSION,
      requestId: "r1",
      draftRef: { draftId: DRAFT, revision: 0 },
      attachmentRefs: fileIds.map((fileId) => ({ kind: "attachment" as const, fileId })),
    });
    async function lost() {
      const fixture = restored("dispatched");
      const page = fixture.open();
      await until(() => page.drafts().sends.r1?.state === "unconfirmed", "the unconfirmed send");
      fixture.host.files.delete(fixture.crew);
      const { drafts } = page.ui.connection;
      const stop = async () => {
        expect(drafts.resendSnapshot("r1")).toBe(true);
        await until(() => one(page)?.why !== undefined, "stopped, with the reason");
        await settle();
      };
      const accept = () => fixture.host.accept(first([fixture.crew, SET_ID]));
      const answer = () =>
        page.socket.deliver({
          type: "session_info",
          sessionId: SESSION,
          isNew: false,
          requestId: "r1",
        });
      /** Settled as sent: no bubble that Edit or Send again could post a second time. */
      const settled = async () => {
        await until(() => one(page) === undefined, "LATE_ACCEPTANCE_SETTLES");
        await settle();
        expect(drafts.resendSnapshot("r1"), "nothing left to send again").toBe(false);
        await settle();
        expect(page.socket.messages(), "sent once, before").toHaveLength(0);
        expect(page.socket.combined()).toHaveLength(0);
        expect(page.drafts().drafts[DRAFT]!.text, "the draft is kept").toBe("Written since.");
        expect(fixture.host.rows.get(DRAFT)).toMatchObject({ text: "Written since." });
        expect(fixture.host.snapshotsOf(DRAFT)).toHaveLength(0);
      };
      return { ...fixture, page, drafts, stop, accept, answer, settled };
    }
    const reconnect = async (page: ReturnType<typeof boot>) => {
      page.ui.stores.connection.setState({ wsStatus: "disconnected" });
      await settle();
      page.ui.stores.connection.setState({ wsStatus: "connected" });
      page.socket.deliver(HELLO);
      await settle();
    };

    test("sends nothing, says why, and leaves the first request unconfirmed", async () => {
      const { host, crew, page, drafts, stop } = await lost();
      await stop();
      await stop();
      expect(page.socket.messages(), "RESEND_MISSING_SENDS").toHaveLength(0);
      expect(page.socket.combined()).toHaveLength(0);
      expect(host.saves, "RESEND_MISSING_SAVES").toEqual([]);
      expect(one(page), "RESEND_MISSING_UNCONFIRMED").toMatchObject({
        snapshotId: "s1",
        requestId: "r1",
        state: "dispatched",
        why: { kind: "failed", reason: WHY },
      });
      expect(page.drafts().sends.r1?.state).toBe("unconfirmed");
      expect(one(page)!.files.map((f) => f.fileId)).toEqual([crew, SET_ID]);
      expect(host.snapshotsOf(DRAFT)).toMatchObject([
        { snapshotId: "s1", requestId: "r1", state: "dispatched", fileIds: [crew, SET_ID] },
      ]);
      // Another device's save of the composer brings the host's list again: the message and its reason stay.
      Object.assign(host.rows.get(DRAFT)!, { text: "Written elsewhere.", revision: 2 });
      await reconnect(page);
      await until(
        () => page.drafts().drafts[DRAFT]!.text === "Written elsewhere.",
        "the other device's save is read",
      );
      expect(one(page)).toMatchObject({ state: "dispatched", why: { reason: WHY } });
      // Check still asks about the first request.
      host.setRecovery({ revision: 4, latestRequestId: "another" });
      await drafts.check("r1");
      expect(page.drafts().sends.r1).toMatchObject({ state: "unconfirmed", checked: "cant_check" });
      expect(one(page)!.why).toMatchObject({ reason: WHY });
      expect(page.socket.messages()).toHaveLength(0);
    });

    test("a late acceptance after the stop settles it", async () => {
      const { stop, accept, answer, settled } = await lost();
      await stop();
      expect(accept()).toBe("kept");
      answer();
      await settled();
    });

    test("an acceptance while its files are read settles it", async () => {
      const { host, net, page, drafts, accept, answer, settled } = await lost();
      const held = gate();
      let asked = false;
      net.reads.push(async () => {
        const read = await host.request(`https://ithaca-harbour.example/api/drafts/${DRAFT}`);
        asked = true;
        await held.opened;
        return read;
      });
      drafts.resendSnapshot("r1");
      await until(() => asked, "the record read");
      accept();
      answer();
      expect(one(page), "taken out at once").toBeUndefined();
      held.open();
      await settled();
    });

    test("a reconnect finds an acceptance whose answer was lost", async () => {
      const { page, stop, accept, settled } = await lost();
      await stop();
      accept();
      await reconnect(page);
      await settled();
    });

    test("Check finds an acceptance whose answer was lost", async () => {
      const { host, page, drafts, stop, accept, settled } = await lost();
      await stop();
      await reconnect(page);
      accept();
      host.setRecovery({ revision: 4, latestRequestId: "r1" });
      await drafts.check("r1");
      await settled();
    });

    test("Check that finds no request gives the message back, to edit", async () => {
      const { host, page, drafts, stop } = await lost();
      await stop();
      host.setRecovery({ revision: 0, latestRequestId: null });
      await drafts.check("r1");
      await until(() => host.snapshotsOf(DRAFT)[0]?.state === "returned", "given back");
      expect(one(page)).toMatchObject({
        state: "returned",
        why: { reason: "The brain has no record of it." },
      });
      expect(page.socket.messages()).toHaveLength(0);
    });

    test("Send again goes, once, when the file is back", async () => {
      const { host, crew, page, drafts, stop } = await lost();
      const file = { ...host.files.get(SET_ID)!, fileId: crew, name: "crew.txt" };
      await stop();
      host.files.set(crew, { ...file, kind: "text", reader: "text", mediaType: "text/plain" });
      drafts.resendSnapshot("r1");
      drafts.resendSnapshot("r1");
      await until(() => page.socket.messages().length > 0, "sent again");
      await settle();
      expect(page.socket.messages()).toHaveLength(1);
      expect(page.socket.messages()[0]!.attachmentRefs?.map((r) => r.fileId)).toEqual([
        crew,
        SET_ID,
      ]);
    });
  });

  test("Send again of a message another tab settled sends nothing", async () => {
    const { host, open } = restored("dispatched");
    const page = open();
    await until(() => page.drafts().sends.r1?.state === "unconfirmed", "the unconfirmed send");
    // The host released it: the message was accepted.
    const row = host.rows.get(DRAFT)!;
    row.snapshots = [];
    row.revision++;
    page.ui.connection.drafts.resendSnapshot("r1");
    await until(() => page.drafts().sends.r1?.state !== "unconfirmed", "the settled send");
    await settle();
    expect(page.drafts().sends.r1?.state ?? "accepted").toBe("accepted");
    expect(page.socket.messages(), "RESEND_RELEASED_SENDS").toHaveLength(0);
    expect(draftSnapshots(page.drafts().drafts[DRAFT]!)).toHaveLength(0);
  });

  test("Send again of a message another tab took back sends nothing and says so", async () => {
    const { host, open } = restored("dispatched");
    const page = open();
    await until(() => page.drafts().sends.r1?.state === "unconfirmed", "the unconfirmed send");
    const row = host.rows.get(DRAFT)!;
    row.snapshots![0]!.state = "returned";
    row.revision++;
    page.ui.connection.drafts.resendSnapshot("r1");
    const mine = () => draftSnapshots(page.drafts().drafts[DRAFT]!)[0];
    await until(() => mine()?.state === "returned", "the message another tab took back");
    await settle();
    expect(mine()!.why).toMatchObject({ reason: "It was changed on another device." });
    expect(page.socket.messages(), "RESEND_RETURNED_SENDS").toHaveLength(0);
  });

  test("a read that fails leaves the message paused and says so, and Send tries again", async () => {
    const { net, open } = restored();
    const page = open();
    await paused(page);
    net.reads.push(refused);
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    expect(one(page)!.preparing).toBe(true);
    const stopped = () => one(page)!.preparing === false;
    await until(stopped, "the record read failed");
    const why = { kind: "failed", reason: expect.stringContaining("couldn't be read") };
    expect(one(page)).toMatchObject({ state: "held", paused: true, why });
    net.sheets.push(refused);
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    expect(one(page)!.why).toBeUndefined();
    await until(stopped, "the preview read failed");
    expect(one(page)).toMatchObject({ state: "held", paused: true, why });
    await settle();
    expect(page.socket.messages(), "FAILED_READ_NOT_SENT").toHaveLength(0);
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    await until(() => page.socket.messages().length === 1, "sent on the third tap");
    expect(page.socket.messages()[0]!.attachments).toHaveLength(2);
    expect(one(page)!.why).toBeUndefined();
  });

  test("a file the host no longer stores is named as such, and the message is not sent without it", async () => {
    const { host, crew, open } = restored();
    const page = open();
    await paused(page);
    host.files.delete(crew);
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    await until(() => one(page)!.why !== undefined, "stopped");
    expect(one(page)).toMatchObject({
      paused: true,
      why: { reason: expect.stringContaining("no longer stored") },
    });
    await settle();
    expect(page.socket.messages(), "MISSING_NOT_SENT").toHaveLength(0);
  });

  test.each(["sent", "cancelled", "given another file"] as const)(
    "a message another device has %s since is not sent from here",
    async (change) => {
      const { host, crew, open } = restored();
      const page = open();
      await paused(page);
      const row = host.rows.get(DRAFT)!;
      if (change === "sent") row.snapshots![0]!.state = "dispatched";
      else if (change === "cancelled") row.snapshots = [];
      else row.snapshots![0]!.fileIds = [crew];
      row.revision++;
      const before = host.calls.length;
      page.ui.connection.drafts.sendPaused(DRAFT, "s1");
      await until(() => one(page)?.preparing !== true, "stopped");
      await settle();
      expect(page.socket.messages(), "MOVED_NOT_SENT").toHaveLength(0);
      // The page sees it in the host's answer: no preview is made and no save
      // is tried for `If-Match` to refuse.
      const since = host.calls.slice(before);
      expect(since.length, "the host was asked").toBeGreaterThan(0);
      expect(
        since.filter((c) => !c.startsWith("GET ") || c.includes("/attachments/")),
        "MOVED_STOPS_AT_THE_READ",
      ).toEqual([]);
      const kept = one(page);
      if (change === "sent") expect(kept?.state, "taken from the host").toBe("dispatched");
      else if (change === "cancelled") expect(kept, "gone here too").toBeUndefined();
      else expect(kept?.files.map((f) => f.fileId)).toEqual([crew]);
    },
  );

  test.each(["cancel", "disconnect", "lock", "login", "dispose"] as const)(
    "%s while its files are read: the late answer sends nothing",
    async (how) => {
      for (const stage of ["reads", "sheets"] as const) {
        const { host, net, open } = restored();
        const page = open();
        await paused(page);
        if (how === "login") {
          page.socket.deliver({ ...HELLO, principalKey: "odysseus" });
          await settle();
        }
        const held = gate();
        let asked = false;
        net[stage].push(async () => {
          asked = true;
          await held.opened;
          return stage === "sheets"
            ? new Response("s1!")
            : host.request(`https://ithaca-harbour.example/api/drafts/${DRAFT}`);
        });
        page.ui.connection.drafts.sendPaused(DRAFT, "s1");
        await until(() => asked, `the ${stage} are asked for`);
        if (how === "cancel")
          page.drafts().patchSnapshot(DRAFT, "s1", { state: "returned", paused: false });
        else if (how === "disconnect") {
          page.ui.stores.connection.setState({ wsStatus: "disconnected" });
          expect(one(page)).toMatchObject({
            preparing: false,
            paused: true,
            why: { kind: "failed" },
          });
          page.ui.stores.connection.setState({ wsStatus: "connected" });
        } else if (how === "lock") await page.ui.authLock.expire("Login changed");
        else if (how === "login") page.socket.deliver({ ...HELLO, principalKey: "circe" });
        else page.ui.dispose();
        held.open();
        await settle();
        expect(page.socket.messages(), `LATE_${how}_${stage}`).toHaveLength(0);
        const states = host.snapshotsOf(DRAFT).map((s) => s.state);
        expect(states, "the host was told of no send").not.toContain("dispatched");
      }
    },
  );

  /** Holds the next answer of `stage`, and starts the message's Send, which then waits for it. */
  const sendHeld = async (
    { host, net }: Pick<ReturnType<typeof restored>, "host" | "net">,
    page: ReturnType<typeof boot>,
    stage: "reads" | "sheets",
  ) => {
    const held = gate();
    let asked = false;
    net[stage].push(async () => {
      asked = true;
      await held.opened;
      return stage === "sheets"
        ? new Response("s1!")
        : host.request(`https://ithaca-harbour.example/api/drafts/${DRAFT}`);
    });
    page.ui.connection.drafts.sendPaused(DRAFT, "s1");
    await until(() => asked, `the ${stage} are asked for`);
    expect(one(page), "the Send is under way").toMatchObject({ preparing: true, paused: true });
    return held;
  };
  const UNSENT = {
    state: "held",
    paused: true,
    preparing: false,
    why: { kind: "failed", reason: expect.stringContaining("couldn't be read") },
  };

  test.each(["reads", "sheets"] as const)(
    "its login returns while the %s of an earlier Send are still out: it can be sent at once, and goes once",
    async (stage) => {
      const fixture = restored();
      const { host, open } = fixture;
      const { request } = host;
      let name = "odysseus";
      host.request = async (url, init) => {
        const { pathname } = new URL(url, "http://fixture.invalid");
        if (pathname.endsWith("/vpn-check"))
          return Response.json({ ok: true, accountKey: `${name}-account` });
        if (name === "circe" && pathname.endsWith("/drafts")) return Response.json({ drafts: [] });
        return request(url, init);
      };
      const page = open();
      const greet = async (next: string) => {
        name = next;
        page.socket.deliver({ ...HELLO, principalKey: next });
        await settle();
      };
      await paused(page);
      await greet("odysseus");
      page.ui.stores.connection.getState().setVpnStatus("connected", "odysseus-account");
      const held = await sendHeld(fixture, page, stage);
      await greet("circe");
      expect(one(page), "kept from the next login").toBeUndefined();
      await greet("odysseus");
      // The earlier answer is still out: nothing else would end that Send here.
      expect(one(page), "RETURNED_LOGIN_CAN_SEND").toMatchObject(UNSENT);
      expect(page.socket.messages()).toHaveLength(0);
      page.ui.connection.drafts.sendPaused(DRAFT, "s1");
      await until(() => page.socket.messages().length > 0, "sent by the new Send");
      held.open();
      await settle();
      expect(page.socket.messages(), "the late answer sends nothing more").toHaveLength(1);
      expect(page.socket.messages()[0]).toMatchObject({
        requestId: "r1",
        text: "Read the labels.",
      });
    },
  );

  // On a host that deletes chats, a chat's drafts stay in the page through a
  // login change, and the chat is checked again for the next login.
  test.each(["reads", "sheets"] as const)(
    "a new sign-in that also has the chat: the late %s of the earlier login's Send send nothing",
    async (stage) => {
      const fixture = restored();
      const { host, open } = fixture;
      const { request } = host;
      host.request = async (url, init) => {
        const { pathname } = new URL(url, "http://fixture.invalid");
        if (pathname.endsWith("/vpn-check"))
          return Response.json({ ok: true, accountKey: "odysseus-account" });
        if (pathname.endsWith("/sessions")) return Response.json({ sessions: [{ id: SESSION }] });
        return request(url, init);
      };
      const page = open();
      const greet = async (principalKey: string) => {
        page.socket.deliver({
          ...HELLO,
          principalKey,
          capabilities: { ...HELLO.capabilities, chatDeletion: true },
        });
        await until(
          () => !page.ui.stores.deletions.getState().validating.has(SESSION),
          "the chat is this login's",
        );
        await settle();
      };
      await paused(page);
      await greet("odysseus");
      const held = await sendHeld(fixture, page, stage);
      await greet("odysseus-again");
      expect(one(page), "the chat's draft stays").toBeDefined();
      held.open();
      await settle();
      expect(page.socket.messages(), "EARLIER_LOGIN_SEND").toHaveLength(0);
      expect(one(page)).toMatchObject(UNSENT);
      expect(host.snapshotsOf(DRAFT).map((s) => s.state)).toEqual(["held"]);
      page.ui.connection.drafts.sendPaused(DRAFT, "s1");
      await until(() => page.socket.messages().length > 0, "sent by this login's own Send");
      await settle();
      expect(page.socket.messages()).toHaveLength(1);
    },
  );

  test.each(["kept", "deleted", "another login"] as const)(
    "a due message's preview is read again only while its draft is here: %s",
    async (how) => {
      vi.useFakeTimers();
      const { host, net, open } = restored();
      host.rows.clear();
      const page = open();
      page.socket.deliver({ ...HELLO, principalKey: "odysseus" });
      await settle();
      for (let i = 0; i < 50; i++) net.sheets.push(refused);
      const id = page.id();
      host.files.set(SET_ID, { ...set, draftId: id });
      page
        .drafts()
        .createSnapshot(
          id,
          SESSION,
          snap({ snapshotId: "s1", requestId: "r1", files: [{ fileId: SET_ID, file: set }] }),
          "",
        );
      const reads = () => host.calls.filter((c) => c.includes("/sheets/")).length;
      for (let i = 0; i < 10 && reads() === 0; i++) {
        vi.advanceTimersByTime(1_000);
        await settle();
      }
      expect(reads(), "the first read failed, and the next one is due in 2 s").toBe(1);
      if (how === "deleted")
        page.ui.stores.deletions.retire({ sessionId: SESSION, historyOwnerIds: [] });
      else if (how === "another login") {
        host.rows.clear();
        page.socket.deliver({ ...HELLO, principalKey: "circe" });
      }
      await settle();
      expect(!!page.drafts().drafts[id], "the draft is here").toBe(how === "kept");
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(1_000);
        await settle();
      }
      expect(reads(), "FRAME_RETRY_ENDS_WITH_ITS_DRAFT").toBe(how === "kept" ? 2 : 1);
      expect(page.socket.messages()).toHaveLength(0);
    },
  );

  test("a message due now whose preview can't be read tries a few times, then returns unsent", async () => {
    vi.useFakeTimers();
    const { host, net, crew, open } = restored();
    host.rows.clear();
    const page = open();
    for (let i = 0; i < 50; i++) net.sheets.push(refused);
    page
      .drafts()
      .createSnapshot(
        page.id(),
        SESSION,
        snap({ snapshotId: "s1", requestId: "r1", files: [{ fileId: SET_ID, file: set }] }),
        "",
      );
    host.files.set(SET_ID, { ...set, draftId: page.id() });
    host.files.delete(crew);
    const mine = () => draftSnapshots(page.drafts().drafts[page.id()])[0]!;
    for (let i = 0; i < 60 && mine().state !== "returned"; i++) {
      vi.advanceTimersByTime(1_000);
      await settle();
    }
    expect(mine()).toMatchObject({
      state: "returned",
      why: { kind: "failed", reason: expect.stringContaining("preview of Photo set") },
    });
    const reads = host.calls.filter((c) => c.includes("/sheets/")).length;
    expect(reads, "FRAME_READS_BOUNDED").toBe(4);
    expect(page.socket.messages()).toHaveLength(0);
  });
});

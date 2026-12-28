/**
 * Pending follow-ups survive a reload (#1002). A message sent while its
 * session is busy waits in the host's in-memory queue and enters the
 * transcript only when its own turn starts, so a client that reloads or
 * reconnects must be told what is still waiting, and every client must learn
 * when an entry is handed to the agent or dropped.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { detectKind } from "../src/attachments/detect";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createUiDb } from "../src/db/client";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { queuedBytes } from "../src/ws/turns";
import { makeFakeBackend } from "./helpers/fake-backend";
import { testPrincipal } from "./helpers/principal";
import { until } from "../../../tests/helpers/until";

const settle = () => new Promise((r) => setTimeout(r, 25));

const SESSION = "sess-ithaca";

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

/** Every turn names the session and then waits until the test finishes it. */
function setup({ activity = false } = {}) {
  const db = createUiDb(":memory:");
  const finishers: Array<() => void> = [];
  const prompts: string[] = [];
  const backend = makeFakeBackend({
    id: "fake",
    startTurn: async ({ bridge, prompt, signal }) => {
      prompts.push(prompt);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: prompts.length === 1 });
      await new Promise<void>((resolve) => {
        finishers.push(resolve);
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      bridge.emit({
        type: "result",
        sessionId: SESSION,
        outcome: "success",
        durationMs: 1,
        numTurns: 1,
        isError: false,
      });
    },
  });
  const store = createActivityStore(db);
  const host = new WsHost({
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    ...(activity ? { activity: { store, stream: createActivityStream(store) } } : {}),
  });
  cleanup = () => {
    for (const finish of finishers) finish();
    host.close();
    db.close();
  };
  async function connect(capabilities?: Record<string, boolean>, principalId?: string) {
    const handlers = createWsHandlers(host, testPrincipal(principalId));
    const sent: string[] = [];
    const ws = { send: (d: string) => sent.push(d) } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    const send = (f: Record<string, unknown>) =>
      handlers.onMessage({ data: JSON.stringify(f) } as MessageEvent, ws);
    if (capabilities) send({ type: "client_hello", protocolRev: 5, capabilities });
    await settle();
    const all = (): any[] => sent.map((x) => JSON.parse(x));
    const frames = (type: string): any[] => all().filter((f) => f.type === type);
    const close = () => handlers.onClose({ code: 1000 } as CloseEvent, ws);
    return { send, frames, all, close };
  }
  /** Start the session's first turn and wait until it is running. */
  async function busy(client: Awaited<ReturnType<typeof connect>>) {
    client.send({ type: "chat_message", text: "Chart the way home", requestId: "req-first" });
    await until(() => finishers.length === 1 && host.coordinator.bySession.has(SESSION));
  }
  function finishCurrent() {
    finishers.at(-1)!();
  }
  return { host, prompts, finishers, connect, busy, finishCurrent };
}

const ids = (frame: any) => frame.followUps.map((f: any) => f.requestId);

describe("session_queue", () => {
  test("follow-ups are reported in send order, to declaring connections only", async () => {
    const s = setup();
    const client = await s.connect({ followUpQueue: true });
    const legacy = await s.connect();
    await s.busy(client);
    client.send({
      type: "chat_message",
      text: "Ask Aeolus about the winds",
      sessionId: SESSION,
      requestId: "req-winds",
    });
    client.send({
      type: "chat_message",
      text: "Keep the bag of winds shut",
      sessionId: SESSION,
      requestId: "req-bag",
    });
    client.send({
      type: "chat_message",
      text: "Steer clear of the Cyclopes",
      sessionId: SESSION,
      requestId: "req-cyclopes",
    });
    await until(() => client.frames("session_queue").length === 3);

    const last = client.frames("session_queue").at(-1);
    expect(last.sessionId).toBe(SESSION);
    expect(ids(last)).toEqual(["req-winds", "req-bag", "req-cyclopes"]);
    expect(last.followUps[0]).toMatchObject({
      text: "Ask Aeolus about the winds",
      queuedAt: expect.any(Number),
      id: expect.any(String),
    });
    expect(new Set(last.followUps.map((f: any) => f.id)).size).toBe(3);
    expect(last.followUps[0].textTruncated, "a whole text is not marked").toBeUndefined();
    // A legacy connection sees exactly the frames it always saw.
    expect(legacy.frames("session_queue")).toEqual([]);
    expect(legacy.frames("status").some((f) => f.status === "queued")).toBe(true);
  });

  test("a client that reloads gets the queue back, and so does a session_resume", async () => {
    const s = setup();
    const first = await s.connect({ followUpQueue: true });
    await s.busy(first);
    first.send({
      type: "chat_message",
      text: "Ask Aeolus about the winds",
      sessionId: SESSION,
      requestId: "req-winds",
    });
    first.send({
      type: "chat_message",
      text: "Keep the bag of winds shut",
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await until(() => first.frames("session_queue").length === 2);
    first.close();

    // The reload: a new socket that declares the capability.
    const reloaded = await s.connect({ followUpQueue: true });
    const snapshot = reloaded.frames("session_queue");
    expect(snapshot).toHaveLength(1);
    expect(ids(snapshot[0])).toEqual(["req-winds", "req-bag"]);
    expect(snapshot[0].started).toBeUndefined();
    expect(snapshot[0].dropped).toBeUndefined();

    // Opening the session replaces its transcript; the queue comes with it.
    reloaded.send({ type: "session_resume", sessionId: SESSION });
    await until(() => reloaded.frames("session_queue").length === 2);
    expect(ids(reloaded.frames("session_queue")[1])).toEqual(["req-winds", "req-bag"]);
  });

  test("a second client sees the follow-up another client queued", async () => {
    const s = setup();
    const phone = await s.connect({ followUpQueue: true });
    const desk = await s.connect({ followUpQueue: true });
    await s.busy(phone);
    phone.send({
      type: "chat_message",
      text: "Ask Aeolus about the winds",
      sessionId: SESSION,
      requestId: "req-winds",
    });
    await until(() => desk.frames("session_queue").length === 1);
    expect(ids(desk.frames("session_queue")[0])).toEqual(["req-winds"]);
  });

  test("a started follow-up leaves the queue ahead of every frame of its own turn", async () => {
    const s = setup();
    const client = await s.connect({ followUpQueue: true });
    await s.busy(client);
    client.send({
      type: "chat_message",
      text: "Ask Aeolus about the winds",
      sessionId: SESSION,
      requestId: "req-winds",
    });
    client.send({
      type: "chat_message",
      text: "Keep the bag of winds shut",
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await until(() => client.frames("session_queue").length === 2);

    s.finishCurrent();
    await until(() => s.prompts.length === 2);
    await until(
      () =>
        client
          .all()
          .some((f) => f.type === "session_queue" && f.started?.requestId === "req-winds") &&
        client.all().some((f) => f.type === "session_info" && f.requestId === "req-winds"),
    );

    const frames = client.all();
    const startedAt = frames.findIndex((f) => f.type === "session_queue" && f.started);
    expect(startedAt, "the host reports the follow-up it handed over").toBeGreaterThan(-1);
    const started = frames[startedAt];
    expect(started.started).toMatchObject({
      requestId: "req-winds",
      text: "Ask Aeolus about the winds",
    });
    expect(ids(started)).toEqual(["req-bag"]);
    // The next turn's own frames all come after, under the turn id it names.
    const nextTurn = frames.findIndex(
      (f, i) => i > startedAt && f.type === "session_info" && f.requestId === "req-winds",
    );
    expect(nextTurn).toBeGreaterThan(startedAt);
    expect(frames[nextTurn].turnId).toBe(started.started.turnId);
    expect(frames.slice(0, startedAt).some((f) => f.turnId === started.started.turnId)).toBe(false);

    // The last one goes the same way, and the queue is then empty.
    s.finishCurrent();
    await until(() => s.prompts.length === 3);
    await until(() => client.frames("session_queue").at(-1)?.started?.requestId === "req-bag");
    const last = client.frames("session_queue").at(-1);
    expect(last.started).toMatchObject({ requestId: "req-bag" });
    expect(last.followUps).toEqual([]);
    // A reload now has nothing to rebuild.
    const reloaded = await s.connect({ followUpQueue: true });
    expect(reloaded.frames("session_queue")).toEqual([]);
  });

  test("a cancelled session's follow-ups are dropped with the reason and not shown after reload", async () => {
    const s = setup();
    const client = await s.connect({ followUpQueue: true });
    await s.busy(client);
    client.send({
      type: "chat_message",
      text: "Ask Aeolus about the winds",
      sessionId: SESSION,
      requestId: "req-winds",
    });
    client.send({
      type: "chat_message",
      text: "Keep the bag of winds shut",
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await until(() => client.frames("session_queue").length === 2);

    client.send({ type: "cancel", sessionId: SESSION });
    await until(() => client.frames("session_queue").length === 3);
    const dropped = client.frames("session_queue")[2];
    expect(dropped.followUps).toEqual([]);
    expect(dropped.dropped.map((d: any) => [d.requestId, d.reason])).toEqual([
      ["req-winds", "Cancelled by user"],
      ["req-bag", "Cancelled by user"],
    ]);
    await until(() => !s.host.coordinator.bySession.has(SESSION));
    expect(s.prompts).toHaveLength(1);

    const reloaded = await s.connect({ followUpQueue: true });
    expect(reloaded.frames("session_queue")).toEqual([]);
    reloaded.send({ type: "session_resume", sessionId: SESSION });
    await until(() => reloaded.frames("session_queue").length === 1);
    expect(reloaded.frames("session_queue")[0].followUps).toEqual([]);
  });

  test("a revoked sender's follow-up is dropped, and the others stay", async () => {
    const s = setup();
    const owner = await s.connect({ followUpQueue: true });
    const borrowed = await s.connect({ followUpQueue: true }, "principal-borrowed-tablet");
    await s.busy(owner);
    borrowed.send({
      type: "chat_message",
      text: "Sail past the Sirens",
      sessionId: SESSION,
      requestId: "req-sirens",
    });
    owner.send({
      type: "chat_message",
      text: "Keep the bag of winds shut",
      sessionId: SESSION,
      requestId: "req-bag",
    });
    await until(() => owner.frames("session_queue").length === 2);

    s.host.revokePrincipals(["principal-borrowed-tablet"], 4001, "revoked");
    await until(() => owner.frames("session_queue").length === 3);
    const frame = owner.frames("session_queue")[2];
    expect(ids(frame)).toEqual(["req-bag"]);
    expect(frame.dropped.map((d: any) => d.requestId)).toEqual(["req-sirens"]);
    expect(frame.dropped[0].reason).toBe("Its sender was signed out.");
  });

  // Fifty is the host's queue depth and 200,000 characters a message's cap.
  // Both alphabets are expensive on the wire: three UTF-8 bytes a character,
  // or six once a control character is escaped. Left to the frame shrinker
  // alone, the list itself would be clipped to fit.
  for (const [alphabet, filler] of [
    ["three-byte characters", "\u2026"],
    ["escaped control characters", "\u0001"],
  ] as const) {
    test(`a full queue of the longest prompts is reported whole, within one frame: ${alphabet}`, async () => {
      const s = setup();
      const client = await s.connect({ followUpQueue: true });
      await s.busy(client);
      for (let i = 0; i < 50; i++) {
        client.send({
          type: "chat_message",
          text: `${i}: Ithaca ${filler.repeat(199_980)}`,
          sessionId: SESSION,
          requestId: `req-${i}`,
        });
      }
      await until(() => client.frames("session_queue").length === 50, undefined, 5000);
      const raw = client
        .all()
        .filter((f) => f.type === "session_queue")
        .at(-1);
      expect(raw.followUps).toHaveLength(50);
      expect(raw.followUps.map((f: any) => f.requestId)).toEqual(
        Array.from({ length: 50 }, (_, i) => `req-${i}`),
      );
      expect(
        Buffer.byteLength(JSON.stringify(raw), "utf8"),
        "under the 512 KB frame bound",
      ).toBeLessThanOrEqual(512_000);
      expect(raw.followUps[0].text.startsWith(`0: Ithaca ${filler}${filler}`)).toBe(true);
      expect(raw.followUps[0].textTruncated, "says the text is only its head").toBe(true);
      expect(raw.followUps[0].text).toMatch(/\u2026\[\d+ chars elided\]$/);
    });
  }

  test("a full queue keeps all 50 messages and the starting message's ten originals (#6626)", async () => {
    const s = setup();
    const client = await s.connect({ followUpQueue: true });
    await s.busy(client);
    client.send({
      type: "chat_message",
      text: "Count the oars.",
      sessionId: SESSION,
      requestId: "oars",
    });
    await until(() => client.frames("session_queue").length === 1);
    const queue = s.host.coordinator.bySession.get(SESSION)!.queue;
    const entry = queue.shift()!;
    // Use the real slot and its admitted entry to exercise the frame budget at full depth.
    const attachmentFiles = Array.from({ length: 10 }, (_, i) => {
      const fileId = `00000000-0000-4000-8000-00000000000${i}`;
      const name = `oar-${i}.txt`;
      return {
        fileId,
        name,
        path: `.brain-ui/attachments/${fileId}/${name}`,
        bytes: 42,
        mediaType: "text/plain",
        sha256: "a".repeat(64),
        kind: "text" as const,
        reader: "text" as const,
      };
    });
    for (let i = 0; i < 50; i++)
      queue.push({
        ...entry,
        followUpId: `fu-${i}`,
        requestId: `req-${i}`,
        text: "Ithaca".repeat(1500),
        attachmentFiles,
      });
    const started = { entry: { ...entry, attachmentFiles }, turnId: "turn-oars" };
    const report = s.host.followUpQueueFrame(SESSION, { started });
    const raw = JSON.stringify(report);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(512_000);
    expect(parseServerMessage(raw).ok).toBe(true);
    expect(report.started?.attachmentFiles).toEqual(attachmentFiles);
    expect(report.followUps.map((view) => view.requestId)).toEqual(queue.map((e) => e.requestId));
    expect(report.followUps.every((view) => view.fileCount === 10 && view.textTruncated)).toBe(
      true,
    );
    expect(report.followUps[0]!.attachmentFiles).toEqual(attachmentFiles);
    expect(report.followUps.at(-1)!.attachmentFiles).toBeUndefined();
    expect(queue.at(-1)!.attachmentFiles).toEqual(attachmentFiles);

    // Large track summaries can fill the frame even after the last pending record goes.
    const tracks = attachmentFiles.map(({ fileId, sha256 }) => {
      const name = "ithaca.geojson";
      const path = `.brain-ui/attachments/${fileId}/${name}`;
      const mediaType = "application/geo+json";
      const data = Buffer.from('{"type":"LineString","coordinates":[[20.7,38.3],[20.71,38.31]]}');
      const meta = detectKind(data, { name, path, mediaType }).track!.meta;
      const summary = { ...meta.summary!, warnings: Array(20).fill("o".repeat(500)) };
      const track = { name, path, bytes: data.length, mediaType, detected: meta.detected, summary };
      return {
        fileId,
        name,
        path,
        bytes: data.length,
        mediaType,
        sha256,
        kind: "track" as const,
        reader: "track" as const,
        track,
      };
    });
    const bounded = s.host.followUpQueueFrame(SESSION, {
      started: { ...started, entry: { ...entry, attachmentFiles: tracks } },
    });
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(512_000);
    expect(parseServerMessage(JSON.stringify(bounded)).ok).toBe(true);
    expect(bounded.started?.attachmentFiles?.map((f) => f.track?.name)).toEqual(
      tracks.map((f) => f.name),
    );
    expect(bounded.started?.attachmentFiles?.[0]?.track?.summary).toBeUndefined();
    expect(tracks[0]!.track.summary.warnings).toHaveLength(20);
  });

  test("a long drop reason is shortened, so the SDK still accepts the report", async () => {
    const s = setup();
    const client = await s.connect({ followUpQueue: true });
    await s.busy(client);
    client.send({
      type: "chat_message",
      text: "Ask Aeolus about the winds",
      sessionId: SESSION,
      requestId: "req-winds",
    });
    await until(() => client.frames("session_queue").length === 1);
    s.host.coordinator.cancelTurn(
      s.host.coordinator.bySession.get(SESSION)!,
      `The route failed: ${"the west wind is contrary ".repeat(80)}`,
    );
    await until(() => client.frames("session_queue").length === 2);
    const report = client.frames("session_queue")[1];
    expect(report.dropped[0].reason.length).toBeLessThanOrEqual(500);
    expect(report.dropped[0].reason.startsWith("The route failed: the west wind")).toBe(true);
    for (const frame of client.frames("session_queue")) {
      expect(
        parseServerMessage(JSON.stringify(frame)).ok,
        "every report passes the SDK's schema",
      ).toBe(true);
    }
  });

  test("an entry being handed over is still pending until its turn reaches the backend", () => {
    const s = setup();
    const entry = {
      followUpId: "fu-1",
      requestId: "req-winds",
      text: "Ask Aeolus",
      attachments: [],
      queuedAt: 1,
    } as never;
    const queued = {
      followUpId: "fu-2",
      requestId: "req-bag",
      text: "Keep the bag shut",
      attachments: [],
      queuedAt: 2,
    } as never;
    const slot = { sessionId: SESSION, handingOver: entry, queue: [queued] } as never;
    s.host.coordinator.bindSession(SESSION, slot);
    expect(s.host.followUpQueueFrame(SESSION).followUps.map((f) => f.requestId)).toEqual([
      "req-winds",
      "req-bag",
    ]);
    expect(s.host.coordinator.sessionsWithFollowUps()).toEqual([SESSION]);
    s.host.coordinator.unregisterTurn(slot);
  });
});

describe("follow_up_withdraw", () => {
  const ACTIONS = { followUpQueue: true, followUpActions: true };
  const WINDS = ["req-winds", "Ask Aeolus about the winds"] as const;
  const BAG = ["req-bag", "Keep the bag of winds shut"] as const;
  const CYCLOPES = ["req-cyclopes", "Steer clear of the Cyclopes"] as const;

  type Client = Awaited<ReturnType<ReturnType<typeof setup>["connect"]>>;

  /** A running turn with `messages` pending behind it, sent and seen by `client`. */
  async function pending(client: Client, messages: readonly (readonly [string, string])[]) {
    for (const [requestId, text] of messages)
      client.send({ type: "chat_message", text, sessionId: SESSION, requestId });
    await until(() => client.frames("session_queue").at(-1)?.followUps.length === messages.length);
  }
  const idOf = (client: Client, requestId: string): string =>
    client
      .frames("session_queue")
      .flatMap((frame) => [...frame.followUps, ...(frame.dropped ?? [])])
      .find((entry) => entry.requestId === requestId).id;
  const answers = (client: Client) =>
    client.frames("session_queue").length + client.frames("follow_up_refused").length;
  /** Ask, and wait for the host's answer. */
  async function withdraw(client: Client, followUpId: string, sessionId = SESSION) {
    const before = answers(client);
    client.send({ type: "follow_up_withdraw", sessionId, followUpId });
    await until(() => answers(client) > before);
  }

  test("the middle of three leaves every client's list, and the other two run in order", async () => {
    const s = setup();
    const phone = await s.connect(ACTIONS);
    const desk = await s.connect(ACTIONS);
    await s.busy(phone);
    await pending(phone, [WINDS, BAG, CYCLOPES]);
    const id = idOf(desk, "req-bag");

    await withdraw(desk, id);
    for (const client of [phone, desk]) {
      const report = client.frames("session_queue").at(-1);
      expect(ids(report)).toEqual(["req-winds", "req-cyclopes"]);
      expect(report.dropped).toEqual([{ id, requestId: "req-bag", reason: "withdrawn" }]);
      expect(client.frames("follow_up_refused")).toEqual([]);
    }

    // Both reload: new connections that ask for the chat again.
    for (let reload = 0; reload < 2; reload += 1) {
      const client = await s.connect(ACTIONS);
      client.send({ type: "session_resume", sessionId: SESSION });
      await until(() => client.frames("session_queue").length === 1);
      expect(ids(client.frames("session_queue")[0])).toEqual(["req-winds", "req-cyclopes"]);
    }

    s.finishCurrent();
    await until(() => s.prompts.length === 2);
    s.finishCurrent();
    await until(() => s.prompts.length === 3);
    s.finishCurrent();
    await until(() => !s.host.coordinator.bySession.has(SESSION));
    expect(s.prompts).toEqual(["Chart the way home", WINDS[1], CYCLOPES[1]]);
    expect(
      phone.all().filter((f) => f.type === "session_info" && f.requestId === "req-bag"),
      "nothing of it reaches the chat",
    ).toEqual([]);
  });

  test("the only pending one can be deleted, and a reload or a resume does not bring it back", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    await s.busy(client);
    await pending(client, [WINDS]);
    await withdraw(client, idOf(client, "req-winds"));
    expect(client.frames("session_queue").at(-1).followUps).toEqual([]);

    const reloaded = await s.connect(ACTIONS);
    expect(reloaded.frames("session_queue")).toEqual([]);
    reloaded.send({ type: "session_resume", sessionId: SESSION });
    await until(() => reloaded.frames("session_queue").length === 1);
    expect(reloaded.frames("session_queue")[0].followUps).toEqual([]);

    s.finishCurrent();
    await until(() => !s.host.coordinator.bySession.has(SESSION));
    expect(s.prompts).toEqual(["Chart the way home"]);
  });

  test("a delete that arrives before the entry is taken wins, though its turn just ended", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    await s.busy(client);
    await pending(client, [WINDS, BAG]);
    s.finishCurrent();
    await withdraw(client, idOf(client, "req-winds"));
    expect(client.frames("follow_up_refused")).toEqual([]);
    await until(() => s.prompts.length === 2);
    expect(s.prompts[1], "the next one runs instead").toBe(BAG[1]);
  });

  test("a delete that arrives once the entry is taken is refused, and it runs exactly once", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    await s.busy(client);
    await pending(client, [WINDS]);
    const id = idOf(client, "req-winds");
    const turn = s.host.coordinator.bySession.get(SESSION)!;
    const replay = s.host.failureReplay;
    const begin = replay.begin.bind(replay);
    let start!: () => void;
    const held = new Promise<void>((resolve) => (start = resolve));
    replay.begin = async (...args) => {
      await held;
      return begin(...args);
    };
    s.finishCurrent();
    await until(() => turn.handingOver?.followUpId === id);

    const refusal = {
      type: "follow_up_refused",
      sessionId: SESSION,
      followUpId: id,
      action: "withdraw",
      code: "started",
      message: "Its turn has already started.",
    };
    await withdraw(client, id);
    expect(client.frames("follow_up_refused")).toEqual([refusal]);
    expect(turn.handingOver?.followUpId, "asked while its turn was being prepared").toBe(id);
    start();
    await until(() => s.prompts.length === 2);
    await withdraw(client, id);
    expect(client.frames("follow_up_refused"), "nor once it runs").toEqual([refusal, refusal]);
    expect(parseServerMessage(JSON.stringify(refusal)).ok).toBe(true);
    s.finishCurrent();
    await until(() => !s.host.coordinator.bySession.has(SESSION));
    await withdraw(client, id);
    expect(client.frames("follow_up_refused").at(-1), "nor after its turn").toEqual(refusal);
    expect(s.prompts).toEqual(["Chart the way home", WINDS[1]]);
    expect(
      client.frames("session_queue").flatMap((f) => f.dropped ?? []),
      "it was never reported as dropped",
    ).toEqual([]);
  });

  test("everything the entry held is released", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    await s.busy(client);
    const turn = s.host.coordinator.bySession.get(SESSION)!;
    // One login holds one context, however many leases are taken on it.
    const leases = () =>
      [...s.host.coordinator.authorizationRegistry.values()].reduce((sum, held) => sum + held, 0);
    const before = leases();
    const settled: unknown[] = [];
    client.send({
      type: "chat_message",
      text: WINDS[1],
      attachments: [{ mediaType: "image/png", data: "aXRoYWNh" }],
      sessionId: SESSION,
      requestId: "req-winds",
    });
    await until(() => turn.queue.length === 1);
    expect(queuedBytes(turn)).toBeGreaterThan(0);
    expect(leases()).toBe(before + 1);
    const release = turn.queue[0]!.releaseAuthorization;
    turn.queue[0]!.releaseAuthorization = () => {
      settled.push("released");
      release();
    };
    await withdraw(client, turn.queue[0]!.followUpId!);
    expect(settled).toEqual(["released"]);
    expect(queuedBytes(turn), "its bytes no longer count against the session").toBe(0);
    expect(leases()).toBe(before);
  });

  test("nothing keeps deleted messages in memory while the turn they waited for runs", async () => {
    const s = setup({ activity: true });
    const client = await s.connect(ACTIONS);
    await s.busy(client);
    const turn = s.host.coordinator.bySession.get(SESSION)!;
    const sent = 10;
    const kept: WeakRef<object>[] = [];
    for (let i = 0; i < sent; i += 1) {
      client.send({
        type: "chat_message",
        text: `Oar ${i}`,
        attachments: [{ mediaType: "image/png", data: "aXRoYWNh" }],
        sessionId: SESSION,
        requestId: `req-oar-${i}`,
      });
      await until(() => turn.queue.length === 1);
      kept.push(new WeakRef(turn.queue[0]!));
      await withdraw(client, turn.queue[0]!.followUpId!);
    }
    // The collector may take a word on the stack for a reference, so a stray
    // one may stay; a reference the host keeps holds every one of them.
    await until(() => {
      Bun.gc(true);
      return kept.filter((entry) => entry.deref()).length <= 2;
    });
    expect(s.host.coordinator.bySession.get(SESSION), "its turn still runs").toBe(turn);
  });

  test("a full queue takes another message once one is deleted", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    await s.busy(client);
    await pending(
      client,
      Array.from({ length: 50 }, (_, i) => [`req-${i}`, `Oar ${i}`] as const),
    );
    const extra = { type: "chat_message", text: "One more oar", sessionId: SESSION };
    client.send({ ...extra, requestId: "req-refused" });
    await until(() => client.frames("error").length === 1);
    expect(client.frames("error")[0].code).toBe("SESSION_QUEUE_FULL");
    await withdraw(client, idOf(client, "req-7"));
    client.send({ ...extra, requestId: "req-taken" });
    await until(
      () => client.frames("session_queue").at(-1).followUps.at(-1).requestId === "req-taken",
    );
    expect(client.frames("session_queue").at(-1).followUps).toHaveLength(50);
    expect(client.frames("error")).toHaveLength(1);
  });

  test("a connection that did not declare the capability changes nothing", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    const old = await s.connect({ followUpQueue: true });
    await s.busy(client);
    await pending(client, [WINDS]);
    const before = old.all().length;
    old.send({
      type: "follow_up_withdraw",
      sessionId: SESSION,
      followUpId: idOf(client, "req-winds"),
    });
    await settle();
    expect(old.all().length, "no answer it could not read").toBe(before);
    expect(s.host.coordinator.bySession.get(SESSION)!.queue).toHaveLength(1);
  });

  test("a follow-up that is not waiting in that session is refused", async () => {
    const s = setup();
    const client = await s.connect(ACTIONS);
    const watching = await s.connect(ACTIONS);
    await s.busy(client);
    await pending(client, [WINDS]);
    const id = idOf(client, "req-winds");
    await withdraw(client, "no-such-follow-up");
    await withdraw(client, id, "another-voyage");
    await withdraw(client, id);
    await withdraw(client, id);
    expect(
      client.frames("follow_up_refused").map((f) => [f.sessionId, f.followUpId, f.code]),
    ).toEqual([
      [SESSION, "no-such-follow-up", "not_pending"],
      ["another-voyage", id, "not_pending"],
      [SESSION, id, "not_pending"],
    ]);
    expect(watching.frames("follow_up_refused"), "only the asker is told").toEqual([]);
  });
});

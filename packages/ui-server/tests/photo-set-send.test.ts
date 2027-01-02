import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import {
  ATTACHMENT_DIR,
  ATTACHMENT_GRACE_MS,
  type AttachmentFile,
  type ChatImageAttachment,
  type Draft,
  type PhotoSetResponse,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  draftSchema,
  serverHelloSchema,
  serverSessionQueueSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

import { createStaticBackendRegistry } from "../src/agent/backend";
import { sweepAttachments } from "../src/attachments/sweep";
import { createPrincipal } from "../src/db/principals";
import { createDraftStore } from "../src/drafts/store";
import { draft0460, draftList0460, transcriptMessage0460 } from "./helpers/attachment-wire-0-46-0";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { httpContractApp } from "./helpers/http-contract-app";
import { addPhoto, digestOf, jpeg, sheetJpeg, sheetsOf } from "./helpers/photo-set-fixture";
import { seedServingDb, writableTestConnection } from "./helpers/serving-seed.js";
import { until } from "../../../tests/helpers/until";

// A photo set on its way through a message (#6581): sent, retried, handed off
// and released with its chats, through a real composition root and socket. The
// prompt a turn starts with is what the agent is told. Odysseus fixtures only.

const SECRET = "photo-set-send-fixture-secret-0123456789";
const DRAFT = "draft-hull";
const TEXT = "Which planks need work before Ithaca?";
const HeaderWebSocket = WebSocket as unknown as {
  new (url: string, options: { headers: Record<string, string> }): WebSocket;
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function harness() {
  const starts: StartTurnRequest[] = [];
  const script = {
    /** Whether the next turn fails in a way its user may retry. */
    failNext: false,
    /** Runs once the next turn's agent has its prompt, before its chat has a name. */
    beforeNamed: () => {},
    /** Keeps the next turn running after its chat has a name. */
    running: async () => {},
  };
  let sessions = 0;
  const backend = (id: "claude" | "pi") => ({
    ...makeFakeBackend({
      id,
      capabilities: { historyRemoval: true, attachments: true },
      getHistory: async () =>
        starts.map((req) => ({ role: "user" as const, content: req.prompt, toolCalls: [] })),
      async startTurn(req) {
        starts.push(req);
        const { beforeNamed, running, failNext: failed } = script;
        Object.assign(script, { beforeNamed: () => {}, running: async () => {}, failNext: false });
        beforeNamed();
        const sessionId = req.sessionId ?? `voyage-${++sessions}`;
        req.bridge.emit({ type: "session_info", sessionId, isNew: !req.sessionId });
        await running();
        req.bridge.emit(
          failed
            ? resultFrame(sessionId, {
                isError: true,
                outcome: "error",
                failure: { errorClass: "server_error", status: 500, message: "Provider failed" },
              })
            : resultFrame(sessionId, req.signal.aborted ? { outcome: "cancelled" } : {}),
        );
      },
    }),
    removeSessionHistory: async () => ({ outcome: "removed" as const }),
  });
  const t = await httpContractApp({
    // The second is where a failed message can be retried on another profile.
    registry: createStaticBackendRegistry([backend("claude"), backend("pi")]),
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => t.close());
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: t.app.fetch,
    websocket: t.app.websocket,
  });
  cleanups.push(() => {
    server.stop(true);
  });
  const owner = seedServingDb(t.app.db, (seeding) =>
    createPrincipal(seeding, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 3600 }),
  );
  const cookie = (await generateSignedCookie("brain_ui_session", owner.id, SECRET)).split(";")[0]!;
  const call = (path: string, init: RequestInit = {}) =>
    t.fetch(`/api${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        cookie,
        origin: "http://localhost",
        host: "localhost",
      },
    });
  const json = (method: string, body: unknown, headers: Record<string, string> = {}) => ({
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const frames: ServerMessage[] = [];
  const ws = new HeaderWebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { cookie, origin: `http://127.0.0.1:${server.port}` },
  });
  cleanups.push(() => ws.close());
  ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
  await until(() => frames.some((f) => f.type === "server_hello"));

  /** Store photos `numbers` in the draft's set, creating it for the first. Leaves it open. */
  async function capture(numbers: number[], draftId = DRAFT): Promise<AttachmentFile> {
    const created = await call(`/drafts/${draftId}/photo-set`, json("POST", { sessionId: null }));
    const { file } = (await created.json()) as PhotoSetResponse;
    for (const number of numbers) {
      const stored = await call(`/attachments/${file.fileId}/photos/${number}`, {
        method: "PUT",
        headers: { "idempotency-key": `${draftId}-${number}`, "content-type": "image/jpeg" },
        body: jpeg(`${draftId} ${number}`),
      });
      expect(stored.status).toBe(201);
    }
    return file;
  }
  /** Capture photos `numbers` and finish the set, with contact sheets of `perSheet` photos when given. */
  async function finishedSet(
    numbers: number[],
    draftId = DRAFT,
    perSheet?: number,
  ): Promise<AttachmentFile> {
    const { fileId } = await capture(numbers, draftId);
    for (const [index, photos] of (perSheet ? sheetsOf(numbers, perSheet) : []).entries()) {
      const stored = await call(`/attachments/${fileId}/sheets/${index + 1}?photos=${photos}`, {
        method: "PUT",
        body: sheetJpeg(photos),
      });
      expect(stored.status).toBe(201);
    }
    const finished = await call(`/attachments/${fileId}/finish`, { method: "POST" });
    expect(finished.status).toBe(200);
    return ((await finished.json()) as PhotoSetResponse).file;
  }
  const upload = async (name: string, draftId = DRAFT) => {
    const stored = await call(`/drafts/${draftId}/files`, {
      method: "POST",
      headers: {
        "idempotency-key": `${draftId}-${name}`,
        "content-type": "text/plain",
        "x-file-name": name,
      },
      body: `${name}: Eurylochus, Perimedes`,
    });
    expect(stored.status).toBe(201);
    return (await stored.json()) as AttachmentFile;
  };
  const load = async (draftId = DRAFT) =>
    (await (await call(`/drafts/${draftId}`)).json()) as Draft;
  const save = (ifMatch: number, body: Record<string, unknown>, draftId = DRAFT) =>
    call(
      `/drafts/${draftId}`,
      json(
        "PUT",
        { sessionId: null, attachmentIds: [], ...body },
        { "if-match": String(ifMatch), "idempotency-key": `${draftId}-save-${ifMatch}` },
      ),
    );
  /** Take what the draft holds as one outgoing message, as the composer does before it sends. */
  const hold = (ifMatch: number, fileIds: string[], draftId = DRAFT) =>
    save(
      ifMatch,
      {
        text: "",
        fileIds: [],
        snapshots: [
          {
            snapshotId: `${draftId}-out`,
            requestId: `${draftId}-send`,
            text: TEXT,
            fileIds,
            state: "dispatched",
          },
        ],
      },
      draftId,
    );
  const message = (
    revision: number,
    fileIds: string[],
    draftId = DRAFT,
    attachments: ChatImageAttachment[] = [],
  ) => ({
    type: "chat_message",
    ...(attachments.length ? { attachments } : {}),
    text: TEXT,
    requestId: `${draftId}-send`,
    draftId,
    draftRef: { draftId, revision },
    attachmentRefs: fileIds.map((fileId) => ({ kind: "attachment", fileId })),
  });
  const send = (
    revision: number,
    fileIds: string[],
    draftId = DRAFT,
    frames: ChatImageAttachment[] = [],
  ) => answer(message(revision, fileIds, draftId, frames), `${draftId}-send`);
  /** Send one frame; its refusal, or the result of the session it named. */
  async function answer(frame: Record<string, unknown>, requestId: string) {
    const seen = frames.length;
    ws.send(JSON.stringify(frame));
    let reply: Extract<ServerMessage, { type: "error" | "result" }> | undefined;
    await until(() => {
      const later = frames.slice(seen);
      const named = later.find((f) => f.type === "session_info" && f.requestId === requestId) as
        | { sessionId: string }
        | undefined;
      reply = later.find(
        (f): f is Extract<ServerMessage, { type: "error" | "result" }> =>
          (f.type === "error" && f.requestId === requestId) ||
          (f.type === "result" && named !== undefined && f.sessionId === named.sessionId),
      );
      return reply !== undefined;
    });
    return reply!;
  }
  /** Capture, finish, hold and send a set as the one attachment of a new chat, with its contact sheets inline. */
  async function sentSet(numbers: number[], draftId = DRAFT, perSheet?: number) {
    const file = await finishedSet(numbers, draftId, perSheet);
    expect((await hold(1, [file.fileId], draftId)).status).toBe(200);
    const sheets = perSheet ? sheetFrames(file, sheetsOf(numbers, perSheet)) : [];
    const result = await send(2, [file.fileId], draftId, sheets);
    const { sessionId } = result as { sessionId: string };
    // Catalog rows commit off the event loop.
    await until(() => row("SELECT 1 FROM sessions WHERE id = ?", sessionId) !== null);
    return { file, sessionId, result };
  }
  /** Send the held set to a chat whose agent is still at work, and let that turn end once the message was decided. */
  async function sendWhileRunning(fileId: string, sheets: ChatImageAttachment[] = []) {
    const turn = Promise.withResolvers<void>();
    cleanups.push(() => turn.resolve());
    script.running = () => turn.promise;
    ws.send(
      JSON.stringify({
        type: "client_hello",
        protocolRev: 5,
        capabilities: { followUpQueue: true },
      }),
    );
    ws.send(
      JSON.stringify({
        type: "chat_message",
        text: "Count the oars.",
        requestId: "oars",
        draftId: "oars",
      }),
    );
    await until(() => frames.some((f) => f.type === "session_info" && f.requestId === "oars"));
    const followUp = message(2, [fileId], DRAFT, sheets);
    ws.send(JSON.stringify({ ...followUp, sessionId: "voyage-1" }));
    await until(() => frames.some((f) => f.type === "status" && f.status === "queued"));
    const { queue } = t.app.wsHost.coordinator.bySession.get("voyage-1")!;
    // Until the host decided about the message; a test asserts what it decided.
    await until(() => queue.length === 0 || messageRef(fileId)).catch(() => {});
    turn.resolve();
    await turnClosed("voyage-1");
  }
  /** Run `action` once, while the host checks the photos of a message. */
  const duringCheck = (action: () => void) => {
    const drafts = t.app.wsHost.drafts!;
    const { photos } = drafts;
    drafts.photos = (setId) => {
      drafts.photos = photos;
      const checked = photos(setId);
      action();
      return checked;
    };
  };
  /** Take the message with the set back, open the set again and add photo `number`, as another tab could. */
  const change = (fileId: string, number: number) => {
    const db = writableTestConnection(t.app.db);
    try {
      const store = createDraftStore(db);
      const [held] = store.get(owner.id, DRAFT).snapshots!;
      for (const snapshots of [[{ ...held!, state: "returned" as const }], []])
        store.save(owner.id, DRAFT, {
          ifMatch: store.get(owner.id, DRAFT).revision,
          idempotencyKey: `take-back-${snapshots.length}`,
          sessionId: null,
          text: TEXT,
          attachmentIds: [],
          fileIds: [fileId],
          snapshots,
        });
      store.reopenPhotoSet(owner.id, fileId);
      addPhoto(store, owner.id, fileId, number, { brain: t.brainPath });
    } finally {
      db.close();
    }
  };
  /** The message is not recorded as sent, and its draft still has the set, open. */
  const expectNotSent = async (fileId: string) => {
    await expectRefs(fileId, [`draft:${DRAFT}`]);
    expect(row("SELECT 1 FROM session_draft_sends WHERE draft_id = ?", DRAFT)).toBeNull();
    expect((await load()).files).toMatchObject([{ fileId, photoSet: { state: "open", count: 2 } }]);
  };
  const messageRef = (fileId: string) =>
    row("SELECT 1 FROM attachment_refs WHERE owner = 'message' AND file_id = ?", fileId) !== null;
  const resume = (sessionId: string) =>
    ws.send(JSON.stringify({ type: "session_resume", sessionId }));
  const row = (sql: string, ...args: string[]) => t.app.db.query(sql).get(...args);
  /** What references the file, once that is `expected`: acceptance records it off the event loop. */
  const expectRefs = async (fileId: string, expected: string[]) => {
    const refs = () =>
      (
        t.app.db
          .query("SELECT owner, owner_id FROM attachment_refs WHERE file_id = ? ORDER BY 1, 2")
          .all(fileId) as { owner: string; owner_id: string }[]
      ).map((r) => `${r.owner}:${r.owner_id}`);
    await until(() => refs().join() === expected.join()).catch(() => {});
    expect(refs()).toEqual(expected);
  };
  /** A turn's slot closes after its result frame; a chat takes a retry or a deletion only then. */
  const turnClosed = (sessionId: string) => {
    const { coordinator } = t.app.wsHost;
    return until(
      () => !coordinator.bySession.has(sessionId) && !coordinator.startingBySession.has(sessionId),
      `the turn of ${sessionId} to close`,
    );
  };
  const deleteChat = async (sessionId: string) => {
    await turnClosed(sessionId);
    const deleted = await call(
      "/chat-deletions",
      json("POST", {
        operationId: `delete-${sessionId}`,
        target: { sessionId },
        expected: { backendId: "claude", generation: 1 },
      }),
    );
    expect(await deleted.json()).toMatchObject({ status: "removed" });
  };
  const photo = (file: AttachmentFile, number: number) =>
    join(t.brainPath, ATTACHMENT_DIR, file.fileId, `photo-${String(number).padStart(3, "0")}.jpg`);
  return {
    t,
    starts,
    script,
    frames,
    call,
    json,
    capture,
    finishedSet,
    upload,
    load,
    save,
    hold,
    send,
    answer,
    sentSet,
    sendWhileRunning,
    duringCheck,
    change,
    expectNotSent,
    messageRef,
    resume,
    row,
    expectRefs,
    turnClosed,
    deleteChat,
    photo,
  };
}

/** The entries of the `<brain-attachments>` block a prompt carries. */
function attachmentBlock(prompt: string): Array<Record<string, unknown>> {
  const match = /<brain-attachments>\n.*\n(.*)\n<\/brain-attachments>$/s.exec(prompt);
  if (!match) throw new Error("no attachment block");
  return JSON.parse(match[1]!);
}

/** The frame a client sends of one photo or one contact sheet of a set. */
const setFrame = (
  { fileId }: AttachmentFile,
  part: { photo?: number; sheet?: number },
  body: Uint8Array,
): ChatImageAttachment => ({
  mediaType: "image/jpeg",
  data: Buffer.from(body).toString("base64"),
  fileId,
  ...part,
});
const sheetFrames = (file: AttachmentFile, sheets: readonly number[][]) =>
  sheets.map((photos, index) => setFrame(file, { sheet: index + 1 }, sheetJpeg(photos)));

test("server_hello advertises photo sets with their own limit", async () => {
  const { frames } = await harness();
  const hello = frames.find((f) => f.type === "server_hello");
  expect(hello).toMatchObject({
    capabilities: { photoSets: true },
    attachmentLimits: { maxFiles: 10, maxTotalBytes: 50_000_000, maxPhotoSetBytes: 150_000_000 },
  });
  expect(serverHelloSchema.safeParse(hello).success).toBe(true);
});

test("a draft reports each unsent message's own files, even after a return or dispatch (#6626)", async () => {
  const h = await harness();
  const set = await h.finishedSet(Array.from({ length: 29 }, (_, i) => i + 1));
  const crew = await h.upload("crew.txt");
  const snapshot = {
    snapshotId: "hull",
    requestId: "req-hull",
    text: TEXT,
    fileIds: [crew.fileId, set.fileId],
  };
  for (const [i, state] of (["held", "dispatched", "returned"] as const).entries()) {
    const saved = await h.save(i + 1, {
      text: "",
      fileIds: [],
      snapshots: [{ ...snapshot, state, files: [{ ...crew, name: "wrong.txt" }] }],
    });
    expect(saved.status).toBe(200);
    const draft = await h.load();
    expect(draft0460.safeParse(draft).success).toBe(true);
    expect(draft.files).toBeUndefined();
    expect(draftSchema.parse(draft).snapshots?.[0]).toMatchObject({
      ...snapshot,
      state,
      files: [crew, set],
    });
  }
});

test("a draft of sixty photos and nine files is saved, reloaded and sent as ten attachments", async () => {
  const h = await harness();
  const numbers = Array.from({ length: 60 }, (_, i) => i + 1);
  const set = await h.finishedSet(numbers);
  const files: string[] = [];
  for (let i = 1; i <= 9; i++) files.push((await h.upload(`crew-${i}.txt`)).fileId);
  const all = [set.fileId, ...files];
  expect((await h.save(1, { text: TEXT, fileIds: all })).status).toBe(200);
  const reloaded = await h.load();
  expect(reloaded.files!.map((f) => f.fileId)).toEqual(all);
  expect(reloaded.files![0]!.photoSet).toMatchObject({ state: "finished", count: 60 });

  expect((await h.hold(2, all)).status).toBe(200);
  expect(draftSchema.parse(await h.load()).snapshots?.[0]?.files).toEqual(reloaded.files);
  expect(await h.send(3, all)).toMatchObject({ type: "result", isError: false });
  const block = attachmentBlock(h.starts[0]!.prompt);
  expect(block).toHaveLength(10);
  expect(block[0]).toEqual({
    id: set.fileId,
    name: "Photo set",
    path: `${ATTACHMENT_DIR}/${set.fileId}`,
    kind: "photo-set",
    bytes: numbers.reduce((sum, n) => sum + jpeg(`${DRAFT} ${n}`).length, 0),
    sha256: set.sha256,
    photos: 60,
    missing: "none",
    inline: "none",
  });
  for (const number of numbers)
    expect(digestOf(readFileSync(h.photo(set, number)))).toBe(digestOf(jpeg(`${DRAFT} ${number}`)));
  await h.expectRefs(set.fileId, ["message:voyage-1"]);
});

test("a set that is still open is not sent", async () => {
  const h = await harness();
  const { fileId } = await h.capture([1, 2]);
  expect(await h.send(1, [fileId])).toMatchObject({
    type: "error",
    message: "The photo set isn't finished. Finish it, then send the message.",
  });
  expect(h.starts).toEqual([]);
});

test("a finished set that no saved message holds is not sent, as it could still be reopened", async () => {
  const h = await harness();
  const { fileId } = await h.finishedSet([1]);
  expect(await h.send(1, [fileId])).toMatchObject({
    type: "error",
    message: "Save the message with its photo set before sending it.",
  });
  expect(h.starts).toEqual([]);
});

test("an altered photo and a missing one refuse the send, each by its number", async () => {
  const h = await harness();
  const set = await h.finishedSet([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect((await h.hold(1, [set.fileId])).status).toBe(200);
  // The same length, so only the digest tells the altered one from the original.
  const altered = jpeg(`${DRAFT} 7`);
  altered[altered.length - 3]! ^= 1;
  chmodSync(h.photo(set, 7), 0o644);
  writeFileSync(h.photo(set, 7), altered);
  expect(await h.send(2, [set.fileId])).toMatchObject({
    type: "error",
    message: "The photo set can't be sent: photo 7 is missing or changed since stored.",
  });
  rmSync(h.photo(set, 9));
  expect(await h.send(2, [set.fileId])).toMatchObject({
    type: "error",
    message: "The photo set can't be sent: photos 7 and 9 are missing or changed since stored.",
  });
  expect(h.starts).toEqual([]);
});

const CHANGED = {
  type: "error",
  code: "ATTACHMENT_REJECTED",
  requestId: `${DRAFT}-send`,
  message:
    "The photo set was changed while the message was being sent. Finish the set, then send the message again.",
};

test("a set that changes while its photos are checked is refused before the agent reads about it", async () => {
  const h = await harness();
  const { fileId } = await h.finishedSet([1]);
  expect((await h.hold(1, [fileId])).status).toBe(200);
  h.duringCheck(() => h.change(fileId, 2));
  expect(await h.send(2, [fileId])).toMatchObject(CHANGED);
  expect(h.starts).toEqual([]);
  await h.expectNotSent(fileId);
});

test("a queued message whose set changed leaves the queue, and its sender is told", async () => {
  const h = await harness();
  const { fileId } = await h.finishedSet([1]);
  expect((await h.hold(1, [fileId])).status).toBe(200);
  h.duringCheck(() => h.change(fileId, 2));
  await h.sendWhileRunning(fileId);
  expect(h.starts).toHaveLength(1);
  expect(h.frames.filter((f) => f.type === "error")).toMatchObject([CHANGED]);
  expect(h.frames.flatMap((f) => (f.type === "session_queue" && f.dropped) || [])).toMatchObject([
    { requestId: CHANGED.requestId, reason: CHANGED.message },
  ]);
  await h.expectNotSent(fileId);
});

test("a queued message sends the set it was checked with", async () => {
  const h = await harness();
  const set = await h.finishedSet([1]);
  expect((await h.hold(1, [set.fileId])).status).toBe(200);
  await h.sendWhileRunning(set.fileId);
  expect(h.starts).toHaveLength(2);
  expect(attachmentBlock(h.starts[1]!.prompt)).toMatchObject([
    { id: set.fileId, sha256: set.sha256 },
  ]);
  await h.expectRefs(set.fileId, ["message:voyage-1"]);
  const reports = h.frames
    .filter((frame) => frame.type === "session_queue")
    .map((frame) => serverSessionQueueSchema.parse(frame));
  expect(reports.flatMap((r) => r.followUps)).toContainEqual(
    expect.objectContaining({
      fileCount: 1,
      attachmentFiles: [
        expect.objectContaining({
          fileId: set.fileId,
          photoSet: expect.objectContaining({ count: 1 }),
        }),
      ],
    }),
  );
  expect(reports.find((r) => r.started)?.started).toMatchObject({
    fileCount: 1,
    attachmentFiles: [{ fileId: set.fileId, photoSet: { count: 1 } }],
  });
});

test("a set that changes after the agent started stops the turn, and nothing is recorded as sent", async () => {
  const h = await harness();
  const { fileId } = await h.finishedSet([1]);
  expect((await h.hold(1, [fileId])).status).toBe(200);
  h.script.beforeNamed = () => h.change(fileId, 2);
  // Until the host decided about the message; the assertions below say what it decided.
  h.script.running = () =>
    until(() => h.frames.some((f) => f.type === "error") || h.messageRef(fileId)).catch(() => {});
  expect(await h.send(2, [fileId])).toMatchObject(CHANGED);
  await h.turnClosed("voyage-1");
  expect(h.frames.findLast((f) => f.type === "result")).toMatchObject({
    outcome: "cancelled",
    outcomeDetail: "host_stop:photo_set",
  });
  await h.expectNotSent(fileId);
});

test("a retried message names its set again as the same one attachment", async () => {
  const h = await harness();
  h.script.failNext = true;
  const { file, sessionId, result } = await h.sentSet([1, 2, 3]);
  const { retryOfTurnId: failedTurnId } = result as { retryOfTurnId?: string };
  expect(failedTurnId).toBeTruthy();
  await h.turnClosed(sessionId);
  const seen = h.frames.length;
  await h.answer({ type: "retry_turn", sessionId, failedTurnId, requestId: "again" }, "again");
  expect(h.frames.slice(seen).find((f) => f.type === "retry_receipt")).toMatchObject({
    state: "accepted",
  });
  expect(h.starts).toHaveLength(2);
  expect(attachmentBlock(h.starts[1]!.prompt)).toEqual(attachmentBlock(h.starts[0]!.prompt));
  await h.expectRefs(file.fileId, [`message:${sessionId}`]);
});

test("a handoff carries the set to the new chat as one attachment", async () => {
  const h = await harness();
  const { file, sessionId } = await h.sentSet([1, 2, 3]);
  const reply = await h.answer(handoffOf(file, sessionId), "handoff-send");
  expect(reply).toMatchObject({ type: "result", isError: false });
  expect(attachmentBlock(h.starts[1]!.prompt)).toEqual(attachmentBlock(h.starts[0]!.prompt));
  await h.expectRefs(file.fileId, ["message:voyage-1", "message:voyage-2"]);
});

test("a handoff names the photo that keeps its set from being carried", async () => {
  const h = await harness();
  const { file, sessionId } = await h.sentSet([1, 2, 3]);
  rmSync(h.photo(file, 2));
  expect(await h.answer(handoffOf(file, sessionId), "handoff-send")).toMatchObject({
    type: "error",
    message:
      "Photo set (photo 2) is missing or changed since it was attached. Uncheck it and try again.",
  });
  expect(h.starts).toHaveLength(1);
});

test("deleting the last chat with the set starts its seven days, and then the whole set goes", async () => {
  const h = await harness();
  const { file, sessionId } = await h.sentSet([1, 2, 3]);
  await h.answer(handoffOf(file, sessionId), "handoff-send");
  await until(() => h.row("SELECT 1 FROM sessions WHERE id = 'voyage-2'") !== null);
  await h.expectRefs(file.fileId, ["message:voyage-1", "message:voyage-2"]);
  const since = () =>
    (
      h.row(
        "SELECT unreferenced_since AS at FROM attachment_files WHERE file_id = ?",
        file.fileId,
      ) as { at: number | null }
    ).at;

  await h.deleteChat("voyage-1");
  await h.expectRefs(file.fileId, ["message:voyage-2"]);
  expect(since()).toBeNull();
  await h.deleteChat("voyage-2");
  await h.expectRefs(file.fileId, []);
  const released = since()!;
  expect(released).toBeNumber();

  const clock = { now: released + ATTACHMENT_GRACE_MS };
  const db = writableTestConnection(h.t.app.db);
  cleanups.push(() => db.close());
  const store = createDraftStore(db, { now: () => clock.now });
  expect(await sweepAttachments(h.t.brainPath, store)).toEqual([]);
  expect(existsSync(h.photo(file, 3))).toBe(true);
  clock.now += 1;
  expect(await sweepAttachments(h.t.brainPath, store)).toEqual([file.fileId]);
  expect(existsSync(join(h.t.brainPath, ATTACHMENT_DIR, file.fileId))).toBe(false);
});

test("a set asked for in a chat that is deleted since takes no photo, and creates no draft for it", async () => {
  const h = await harness();
  const { sessionId } = await h.sentSet([1]);
  const asked = await h.call("/drafts/draft-mast/photo-set", h.json("POST", { sessionId }));
  const { file } = (await asked.json()) as PhotoSetResponse;
  await h.deleteChat(sessionId);
  const first = await h.call(`/attachments/${file.fileId}/photos/1`, {
    method: "PUT",
    headers: { "idempotency-key": "mast-1", "content-type": "image/jpeg" },
    body: jpeg("mast 1"),
  });
  expect(first.status).toBe(410);
  expect(await first.json()).toMatchObject({ error: "DRAFT_CHAT_RETIRED" });
  expect((await h.call("/drafts/draft-mast")).status).toBe(404);
});

test("a 0.46.0 client loads a draft list, a draft and a transcript that hold a full set, and loses nothing of them", async () => {
  const h = await harness();
  const set = await h.finishedSet([1, 2]);
  const crew = await h.upload("crew.txt");
  // Larger than any single original an earlier client accepts.
  seedServingDb(h.t.app.db, (db) =>
    db.run("UPDATE attachment_files SET bytes = 150000000 WHERE file_id = ?", [set.fileId]),
  );
  const ids = [set.fileId, crew.fileId];
  expect((await h.save(1, { text: TEXT, fileIds: ids })).status).toBe(200);

  const list = await (await h.call("/drafts")).json();
  expect(list.drafts).toMatchObject([{ draftId: DRAFT, preview: TEXT, fileCount: 2 }]);
  expect(draftList0460.parse(list)).toEqual(list);
  const draft = await h.load();
  expect(draft.files!.map((f) => f.fileId)).toEqual(ids);
  expect(draft0460.parse(draft)).toEqual(draft as never);

  expect((await h.hold(2, ids)).status).toBe(200);
  const { sessionId } = (await h.send(3, ids)) as { sessionId: string };
  h.frames.length = 0;
  h.resume(sessionId);
  const history = () =>
    h.frames.findLast((f) => f.type === "session_history") as
      | Extract<ServerMessage, { type: "session_history" }>
      | undefined;
  await until(() => history() !== undefined);
  const [message] = history()!.messages;
  expect(message!.content).toBe(TEXT);
  expect(message!.attachmentFiles!.map((f) => f.fileId)).toEqual(ids);
  expect(transcriptMessage0460.parse(message)).toEqual(message as never);
});

// What of a set travels with its message (#6584).

/** The user messages of a chat as a client that opens it now reads them. */
async function replayed(h: Awaited<ReturnType<typeof harness>>, sessionId: string) {
  const history = () =>
    h.frames.findLast((f) => f.type === "session_history" && f.sessionId === sessionId) as
      | Extract<ServerMessage, { type: "session_history" }>
      | undefined;
  h.frames.length = 0;
  h.resume(sessionId);
  await until(() => history() !== undefined);
  return history()!.messages;
}

test("a set's contact sheets travel inline, and the message records that they are no pictures of the user's", async () => {
  const h = await harness();
  const numbers = [1, 2, 4, 5, 6, 9];
  const { file, sessionId } = await h.sentSet(numbers, DRAFT, 3);
  const [turn] = h.starts;
  expect(turn!.attachments).toEqual(
    sheetFrames(file, [
      [1, 2, 4],
      [5, 6, 9],
    ]),
  );
  expect(attachmentBlock(turn!.prompt)).toMatchObject([
    {
      photos: 6,
      missing: "3, 7-8",
      contact_sheets: { files: "sheet-001.jpg to sheet-002.jpg", photos_per_sheet: 3 },
      inline: "contact sheets 1-2",
    },
  ]);
  const [message] = await replayed(h, sessionId);
  // The recorded files reproduce the prompt, so the reader sees only what was typed.
  expect(message).toMatchObject({
    content: TEXT,
    attachmentFiles: [
      {
        fileId: file.fileId,
        photoSet: {
          count: 6,
          missing: "3, 7-8",
          sheets: { count: 2, photosPerSheet: 3 },
          inline: { photos: [], sheets: [1, 2] },
        },
      },
    ],
  });
});

test("a small set travels as its photos, each by its number", async () => {
  const h = await harness();
  const file = await h.finishedSet([1, 3, 4]);
  expect((await h.hold(1, [file.fileId])).status).toBe(200);
  const frames = [1, 3, 4].map((photo) => setFrame(file, { photo }, jpeg(`frame ${photo}`)));
  expect(await h.send(2, [file.fileId], DRAFT, frames)).toMatchObject({ isError: false });
  expect(h.starts[0]!.attachments).toEqual(frames);
  expect(attachmentBlock(h.starts[0]!.prompt)).toMatchObject([
    { photos: 3, missing: "2", inline: "photos 1, 3-4" },
  ]);
});

test("a frame that is no part of its set refuses the message before the agent starts", async () => {
  const h = await harness();
  const file = await h.finishedSet([1, 2, 4, 5, 6], DRAFT, 5);
  expect((await h.hold(1, [file.fileId])).status).toBe(200);
  const sheet = sheetJpeg([1, 2, 4, 5, 6]);
  const refusals: [string, ChatImageAttachment[]][] = [
    ["ALTERED_SHEET", [setFrame(file, { sheet: 1 }, sheetJpeg([1, 2, 3, 4, 5]))]],
    ["UNKNOWN_SHEET", [setFrame(file, { sheet: 2 }, sheet)]],
    ["DELETED_PHOTO", [setFrame(file, { photo: 3 }, jpeg("frame 3"))]],
    ["NEITHER", [setFrame(file, {}, sheet)]],
    ["BOTH", [setFrame(file, { photo: 1, sheet: 1 }, sheet)]],
    ["TWICE", [setFrame(file, { sheet: 1 }, sheet), setFrame(file, { sheet: 1 }, sheet)]],
  ];
  for (const [label, frames] of refusals)
    expect(await h.send(2, [file.fileId], DRAFT, frames), label).toMatchObject({
      type: "error",
      code: "ATTACHMENT_REJECTED",
      message: "An image isn't part of the photo set it names. Open the set and finish it again.",
    });
  expect(h.starts).toEqual([]);
  // The same set with its own sheet is sent.
  const own = [setFrame(file, { sheet: 1 }, sheet)];
  expect(await h.send(2, [file.fileId], DRAFT, own)).toMatchObject({ isError: false });
});

test("an altered contact sheet refuses the send, though no frame of it travels", async () => {
  const h = await harness();
  const file = await h.finishedSet([1, 2, 3, 4, 5], DRAFT, 5);
  expect((await h.hold(1, [file.fileId])).status).toBe(200);
  const path = join(h.t.brainPath, ATTACHMENT_DIR, file.fileId, "sheet-001.jpg");
  chmodSync(path, 0o644);
  writeFileSync(path, sheetJpeg([1, 2, 3, 4, 6]));
  expect(await h.send(2, [file.fileId])).toMatchObject({
    type: "error",
    message:
      "The photo set can't be sent: its overview is missing or changed since stored. Open the set and finish it again.",
  });
  expect(h.starts).toEqual([]);
});

test("a retried set travels with the same contact sheets, and its receipt counts no picture", async () => {
  const h = await harness();
  h.script.failNext = true;
  const { sessionId, result } = await h.sentSet([1, 2, 3, 4, 5, 6], DRAFT, 3);
  const { retryOfTurnId: failedTurnId } = result as { retryOfTurnId?: string };
  await h.turnClosed(sessionId);
  const seen = h.frames.length;
  await h.answer({ type: "retry_turn", sessionId, failedTurnId, requestId: "again" }, "again");
  expect(h.frames.slice(seen).find((f) => f.type === "retry_receipt")).toMatchObject({
    state: "accepted",
    attachmentCount: 0,
  });
  const [first, second] = h.starts;
  expect(first!.attachments).toHaveLength(2);
  expect(second!.attachments).toEqual(first!.attachments);
  expect(second!.prompt).toBe(first!.prompt);
});

test("a handoff names a set's contact sheets and says that none was sent", async () => {
  const h = await harness();
  const { file, sessionId } = await h.sentSet([1, 2, 3, 4, 5, 6], DRAFT, 3);
  expect(await h.answer(handoffOf(file, sessionId), "handoff-send")).toMatchObject({
    isError: false,
  });
  const [sent, carried] = h.starts;
  expect(carried!.attachments ?? []).toEqual([]);
  expect(attachmentBlock(carried!.prompt)).toEqual([
    { ...attachmentBlock(sent!.prompt)[0]!, inline: "none" },
  ]);
});

test("a set retried on another profile travels there with the contact sheets it was sent with", async () => {
  const h = await harness();
  h.script.failNext = true;
  const { file, sessionId, result } = await h.sentSet([1, 2, 3, 4, 5, 6], DRAFT, 3);
  const { retryOfTurnId } = result as { retryOfTurnId?: string };
  await h.turnClosed(sessionId);
  const { handoff, ...frame } = handoffOf(file, sessionId);
  const { attachmentRefs: _none, ...retry } = handoff;
  const reply = await h.answer(
    { ...frame, text: "", providerId: "pi", handoff: { ...retry, retryOfTurnId } },
    "handoff-send",
  );
  expect(reply).toMatchObject({ type: "result", isError: false });
  const [first, again] = h.starts;
  expect(first!.attachments).toHaveLength(2);
  expect(again!.attachments).toEqual(first!.attachments);
  expect(again!.prompt).toBe(first!.prompt);
});

test("a queued message with a set counts it as a file and none of its sheets as a picture", async () => {
  const h = await harness();
  const file = await h.finishedSet([1, 2, 3, 4, 5, 6], DRAFT, 3);
  expect((await h.hold(1, [file.fileId])).status).toBe(200);
  await h.sendWhileRunning(
    file.fileId,
    sheetFrames(file, [
      [1, 2, 3],
      [4, 5, 6],
    ]),
  );
  const queued = h.frames.flatMap((f) => (f.type === "session_queue" ? f.followUps : []));
  expect(queued[0]).toMatchObject({ text: TEXT, fileCount: 1 });
  expect(queued[0]).not.toHaveProperty("attachmentCount");
  expect(h.starts[1]!.attachments).toHaveLength(2);
});

function handoffOf(file: AttachmentFile, sourceSessionId: string) {
  return {
    type: "chat_message",
    text: "Penelope takes over the hull.",
    providerId: "claude",
    requestId: "handoff-send",
    draftId: "handoff-hull",
    source: "handoff",
    handoff: {
      handoffId: "handoff-hull",
      sourceSessionId,
      references: [],
      attachmentRefs: [{ kind: "attachment", fileId: file.fileId }],
    },
  };
}

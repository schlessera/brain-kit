import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import { generateSignedCookie } from "hono/cookie";
import type { ServerMessage, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { serverHelloSchema } from "@schlessera/brain-ui-sdk/schemas";
import { SESSION_DRAFT_LIMITS } from "@schlessera/brain-ui-sdk/protocol";

import { createStaticBackendRegistry } from "../src/agent/backend";
import { createPrincipal, revokePrincipal } from "../src/db/principals";
import { createDraftStore } from "../src/drafts/store";
import { MAX_WS_MESSAGE_BYTES } from "../src/ws/shrink";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { httpContractApp, type HttpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed.js";

// An accepted chat message consumes exactly the draft revision it names, at
// the moment the host accepts it, over a real socket and the mounted routes.

const SECRET = "drafts-send-fixture-secret-0123456789";
const HeaderWebSocket = WebSocket as unknown as {
  new (url: string, options: { headers: Record<string, string> }): WebSocket;
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PNG_BASE64 = Buffer.from(PNG).toString("base64");

/** A message that `settled` sends: its turn is no part of any case, and ends at once. */
const PROBE = "Is the harbour quiet?";

/** A backend that names its session only when the test releases the turn. */
function heldBackend() {
  const starts: StartTurnRequest[] = [];
  let probes = 0;
  const releases: Array<() => void> = [];
  let sessions = 0;
  const backend = makeFakeBackend({
    id: "fixture",
    async startTurn(req) {
      if (req.prompt.includes(PROBE)) {
        const sessionId = `probe-${++probes}`;
        req.bridge.emit({ type: "session_info", sessionId, isNew: true });
        req.bridge.emit(resultFrame(sessionId, { outcome: undefined, costUsd: undefined }));
        return;
      }
      starts.push(req);
      await new Promise<void>((resolve) => {
        let settled = false;
        const release = () => {
          if (settled) return;
          settled = true;
          req.signal.removeEventListener("abort", release);
          const index = releases.indexOf(release);
          if (index !== -1) releases.splice(index, 1);
          resolve();
        };
        releases.push(release);
        req.signal.addEventListener("abort", release, { once: true });
        if (req.signal.aborted) release();
      });
      if (req.signal.aborted) return;
      const sessionId = req.sessionId ?? `voyage-${++sessions}`;
      req.bridge.emit({ type: "session_info", sessionId, isNew: !req.sessionId });
      req.bridge.emit(resultFrame(sessionId, { outcome: undefined, costUsd: undefined }));
    },
  });
  return { backend, starts, release: () => releases.shift()?.() };
}

async function harness() {
  const held = heldBackend();
  const t: HttpContractApp = await httpContractApp({
    registry: createStaticBackendRegistry([held.backend]),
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
  const principal = seedServingDb(t.app.db, (seeding) =>
    createPrincipal(seeding, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 3600 }),
  );
  const cookie = (await generateSignedCookie("brain_ui_session", principal.id, SECRET)).split(
    ";",
  )[0]!;
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", "http://localhost");
    headers.set("host", "localhost");
    return t.fetch(path, { ...init, headers });
  };
  const put = async (
    draftId: string,
    ifMatch: number,
    key: string,
    body: { sessionId: string | null; text: string; attachmentIds: string[] },
  ) =>
    call(`/api/drafts/${draftId}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": String(ifMatch),
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
    });
  const upload = async (draftId: string, key: string) =>
    (
      (await (
        await call(`/api/drafts/${draftId}/attachments`, {
          method: "POST",
          headers: { "content-type": "image/png", "idempotency-key": key },
          body: PNG,
        })
      ).json()) as { attachmentId: string }
    ).attachmentId;
  const bind = (draftId: string, sessionId: string, requestId: string) =>
    call(`/api/drafts/${draftId}/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, requestId }),
    });

  const connect = async () => {
    const frames: ServerMessage[] = [];
    const ws = new HeaderWebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { cookie, origin: `http://127.0.0.1:${server.port}` },
    });
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as ServerMessage;
        frames.push(frame);
        if (frame.type === "server_hello") resolve();
      });
      ws.addEventListener("error", () => reject(new Error("socket failed")));
    });
    return {
      frames,
      send: (frame: object) => ws.send(JSON.stringify(frame)),
      close: () => ws.close(),
    };
  };
  const { frames, send } = await connect();
  return {
    t,
    held,
    call,
    put,
    upload,
    bind,
    connect,
    principalId: principal.id,
    frames,
    send,
    // A watchdog, not a product timing. Each wait is a turn starting or a frame
    // arriving through the host: at most 417 ms unloaded and 773 ms under the
    // determinism gate's burners (#6523, five runs each), and past 2,000 ms on a
    // hosted three-worker unit shard. 15 s stops a hang well inside Bun's 30 s cap.
    until: (condition: () => boolean, what: string) => until(condition, what, 15_000),
  };
}

test("server_hello advertises draft storage with its limits beside the boolean capabilities", async () => {
  const h = await harness();
  const hello = h.frames.find((f) => f.type === "server_hello");
  expect(hello).toMatchObject({
    capabilities: { sessionDrafts: true },
    sessionDraftLimits: SESSION_DRAFT_LIMITS,
  });
  // A client built before #979 parses capabilities as booleans: the frame survives.
  expect(serverHelloSchema.safeParse(hello).success).toBe(true);
  expect(
    serverHelloSchema.safeParse({
      ...hello,
      capabilities: {
        ...(hello as { capabilities: object }).capabilities,
        sessionDrafts: SESSION_DRAFT_LIMITS,
      },
    }).success,
  ).toBe(false);
});

test("a delayed first-send acknowledgement keeps newer edits, and only that request can bind them to its session", async () => {
  const h = await harness();
  const image = await h.upload("draft-ithaca", "u-1");
  expect(
    (
      await h.put("draft-ithaca", 0, "s-1", {
        sessionId: null,
        text: "Sail for Ithaca",
        attachmentIds: [image],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await h.put("draft-troy", 0, "t-1", {
        sessionId: null,
        text: "Leave Troy",
        attachmentIds: [],
      })
    ).status,
  ).toBe(200);

  h.send({
    type: "chat_message",
    text: "Sail for Ithaca",
    attachments: [{ data: PNG_BASE64, mediaType: "image/png" }],
    requestId: "request-ithaca",
    draftId: "draft-ithaca",
    draftRef: { draftId: "draft-ithaca", revision: 1 },
  });
  await h.until(() => h.held.starts.length === 1, "the turn to start");
  // Typed while the acknowledgement is still out: revision 2, image kept.
  expect(
    (
      await h.put("draft-ithaca", 1, "s-2", {
        sessionId: null,
        text: "Sail for Ithaca, then rest",
        attachmentIds: [image],
      })
    ).status,
  ).toBe(200);
  h.held.release();
  await h.until(() => h.frames.some((f) => f.type === "session_info"), "session_info");
  const info = h.frames.find((f) => f.type === "session_info") as Extract<
    ServerMessage,
    { type: "session_info" }
  >;
  expect(info).toMatchObject({ requestId: "request-ithaca", draftId: "draft-ithaca" });

  const kept = await (await h.call("/api/drafts/draft-ithaca")).json();
  expect(kept).toMatchObject({ revision: 2, sessionId: null, text: "Sail for Ithaca, then rest" });
  expect(kept.attachments).toHaveLength(1);
  expect(await (await h.call("/api/drafts/draft-troy")).json()).toMatchObject({
    revision: 1,
    text: "Leave Troy",
  });

  // Only the accepted request's own draft binds to the session it started.
  expect(
    await (await h.bind("draft-ithaca", info.sessionId, "request-other")).json(),
  ).toMatchObject({ error: "DRAFT_NOT_ACCEPTED" });
  expect(
    await (await h.bind("draft-ithaca", "voyage-elsewhere", "request-ithaca")).json(),
  ).toMatchObject({ error: "DRAFT_NOT_ACCEPTED" });
  expect(await (await h.bind("draft-troy", info.sessionId, "request-ithaca")).json()).toMatchObject(
    { error: "DRAFT_NOT_ACCEPTED" },
  );
  const bound = await h.bind("draft-ithaca", info.sessionId, "request-ithaca");
  expect(bound.status).toBe(200);
  expect(await bound.json()).toEqual({ revision: 3 });
  expect(await (await h.bind("draft-ithaca", info.sessionId, "request-ithaca")).json()).toEqual({
    revision: 3,
  });
  expect(await (await h.call("/api/drafts/draft-ithaca")).json()).toMatchObject({
    revision: 3,
    sessionId: info.sessionId,
    text: "Sail for Ithaca, then rest",
  });
  // A stale save from a device that still thinks the draft is unbound conflicts.
  const stale = await h.put("draft-ithaca", 3, "s-stale", {
    sessionId: null,
    text: "x",
    attachmentIds: [],
  });
  expect(stale.status).toBe(409);
});

test("an accepted send consumes its current revision and that draft's images, nothing else", async () => {
  const h = await harness();
  const mine = await h.upload("draft-ithaca", "u-1");
  const theirs = await h.upload("draft-troy", "u-2");
  expect(
    (
      await h.put("draft-ithaca", 0, "s-1", {
        sessionId: null,
        text: "Sail for Ithaca",
        attachmentIds: [mine],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await h.put("draft-troy", 0, "t-1", {
        sessionId: null,
        text: "Leave Troy",
        attachmentIds: [theirs],
      })
    ).status,
  ).toBe(200);
  h.send({
    type: "chat_message",
    text: "Sail for Ithaca",
    attachments: [{ data: PNG_BASE64, mediaType: "image/png" }],
    requestId: "request-ithaca",
    draftId: "draft-ithaca",
    draftRef: { draftId: "draft-ithaca", revision: 1 },
  });
  await h.until(() => h.held.starts.length === 1, "the turn to start");
  // Not accepted yet: the draft is untouched while the turn is still unnamed.
  expect((await h.call("/api/drafts/draft-ithaca")).status).toBe(200);
  h.held.release();
  await h.until(() => h.frames.some((f) => f.type === "session_info"), "session_info");
  const gone = await h.call("/api/drafts/draft-ithaca");
  expect(gone.status).toBe(410);
  expect(await gone.json()).toMatchObject({ error: "DRAFT_DELETED", tombstoneRevision: 2 });
  expect(
    h.t.app.db
      .query("SELECT attachment_id FROM session_draft_attachments ORDER BY attachment_id")
      .all(),
  ).toEqual([{ attachment_id: theirs }]);
  expect(await (await h.call("/api/drafts/draft-troy")).json()).toMatchObject({
    revision: 1,
    text: "Leave Troy",
    attachments: [{ attachmentId: theirs }],
  });
  // A late autosave of the sent revision cannot bring it back.
  expect(
    (
      await h.put("draft-ithaca", 1, "s-late", {
        sessionId: null,
        text: "Sail for Ithaca",
        attachmentIds: [],
      })
    ).status,
  ).toBe(410);
});

test("a queued follow-up consumes its session's draft when queued; another session's draft and a stale ref stay", async () => {
  const h = await harness();
  // Start voyage-1 and hold it running.
  h.send({ type: "chat_message", text: "Sail for Ithaca", requestId: "r-1" });
  await h.until(() => h.held.starts.length === 1, "the first turn");
  h.held.release();
  await h.until(() => h.frames.some((f) => f.type === "result"), "the first result");
  h.send({ type: "chat_message", sessionId: "voyage-1", text: "Keep rowing", requestId: "r-2" });
  await h.until(() => h.held.starts.length === 2, "the resumed turn");

  expect(
    (
      await h.put("draft-a", 0, "a-1", {
        sessionId: "voyage-1",
        text: "Then the Sirens",
        attachmentIds: [],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await h.put("draft-b", 0, "b-1", {
        sessionId: "voyage-2",
        text: "Elsewhere",
        attachmentIds: [],
      })
    ).status,
  ).toBe(200);
  // Names voyage-1, but sent from voyage-2's draft: not this session's draft.
  h.send({
    type: "chat_message",
    sessionId: "voyage-1",
    text: "Elsewhere",
    requestId: "r-3",
    draftRef: { draftId: "draft-b", revision: 1 },
  });
  // voyage-1's own draft, sent at its current revision.
  h.send({
    type: "chat_message",
    sessionId: "voyage-1",
    text: "Then the Sirens",
    requestId: "r-4",
    draftRef: { draftId: "draft-a", revision: 1 },
  });
  await h.until(
    () =>
      ["r-3", "r-4"].every((requestId) =>
        h.frames.some(
          (f) => f.type === "status" && f.status === "queued" && f.requestId === requestId,
        ),
      ),
    "both named requests queued",
  );
  expect(
    h.frames
      .filter(
        (f) =>
          f.type === "status" &&
          f.status === "queued" &&
          ["r-3", "r-4"].includes(f.requestId ?? ""),
      )
      .map((f) => (f as Extract<ServerMessage, { type: "status" }>).requestId)
      .sort(),
    "DRAFT_QUEUE_CORRELATES_EXACT_ACCEPTED_REQUESTS",
  ).toEqual(["r-3", "r-4"]);
  expect((await h.call("/api/drafts/draft-a")).status).toBe(410);
  expect(await (await h.call("/api/drafts/draft-b")).json()).toMatchObject({
    revision: 1,
    sessionId: "voyage-2",
  });
  h.held.release();
  await h.until(() => h.held.starts.length === 3, "the first queued turn");
  h.held.release();
  await h.until(() => h.held.starts.length === 4, "the second queued turn");
  h.held.release();
  await h.until(() => h.frames.filter((f) => f.type === "result").length === 4, "every result");
  expect(await (await h.call("/api/drafts/draft-b")).json()).toMatchObject({ revision: 1 });
});

test("a refused message consumes nothing", async () => {
  const h = await harness();
  expect(
    (await h.put("draft-ithaca", 0, "s-1", { sessionId: null, text: "Sail", attachmentIds: [] }))
      .status,
  ).toBe(200);
  // An invalid image is refused before routing: no acceptance, no consumption.
  h.send({
    type: "chat_message",
    text: "Sail",
    attachments: [{ data: PNG_BASE64, mediaType: "image/tiff" }],
    requestId: "r-bad",
    draftRef: { draftId: "draft-ithaca", revision: 1 },
  });
  await h.until(() => h.frames.some((f) => f.type === "error"), "the refusal");
  expect(h.held.starts).toHaveLength(0);
  expect(await (await h.call("/api/drafts/draft-ithaca")).json()).toMatchObject({
    revision: 1,
    text: "Sail",
  });
});

test("draft storage operations and a refused bind never start a turn", async () => {
  const h = await harness();
  const image = await h.upload("draft-quiet", "u");
  expect(
    (await h.put("draft-quiet", 0, "s", { sessionId: null, text: "Hush", attachmentIds: [image] }))
      .status,
  ).toBe(200);
  expect((await h.call("/api/drafts")).status).toBe(200);
  expect((await h.call("/api/drafts/draft-quiet")).status).toBe(200);
  expect(await (await h.bind("draft-quiet", "voyage-1", "r")).json()).toMatchObject({
    error: "DRAFT_NOT_ACCEPTED",
  });
  expect(
    (await h.call("/api/drafts/draft-quiet", { method: "DELETE", headers: { "if-match": "1" } }))
      .status,
  ).toBe(204);
  await Bun.sleep(20);
  expect(h.held.starts).toHaveLength(0);
  // Only the connection's own hello and idle status: no session, turn or reply frame.
  expect(
    h.frames.filter(
      (f) => !(f.type === "server_hello" || (f.type === "status" && f.status === "idle")),
    ),
  ).toEqual([]);
});

// One Send in one frame (#6281): the save its `PUT` would make, answered first,
// then the message through the whole chat path.

type Receipt = Extract<ServerMessage, { type: "draft_save_receipt" }>;
type Harness = Awaited<ReturnType<typeof harness>>;

interface Combined {
  draftId?: string;
  requestId?: string;
  key?: string;
  ifMatch?: number | null;
  sessionId?: string | null;
  text?: string;
  save?: Record<string, unknown>;
  message?: Record<string, unknown>;
}

/** A combined Send of one text message, with whatever a case changes. */
function combined({
  draftId = "draft-ithaca",
  requestId = "request-ithaca",
  key = "send-1",
  ifMatch = 0,
  sessionId = null,
  text = "Sail for Ithaca",
  save = {},
  message = {},
}: Combined = {}) {
  return {
    type: "draft_save_and_send",
    draftId,
    ...(ifMatch === null ? {} : { ifMatch }),
    idempotencyKey: key,
    save: {
      sessionId,
      text: "",
      attachmentIds: [],
      snapshots: [
        { snapshotId: `s-${requestId}`, requestId, text, fileIds: [], state: "dispatched" },
      ],
      ...save,
    },
    message: {
      type: "chat_message",
      text,
      requestId,
      ...(sessionId ? { sessionId } : {}),
      ...message,
    },
  };
}

const receipts = (frames: ServerMessage[], requestId?: string) =>
  frames.filter(
    (f): f is Receipt =>
      f.type === "draft_save_receipt" && (!requestId || f.requestId === requestId),
  );

/** What the database holds of a draft, whatever an API says of it. */
const rowOf = (h: Harness, draftId: string) => {
  const row = h.t.app.db
    .query(
      "SELECT revision, text, deleted_at, outgoing_snapshots FROM session_drafts WHERE draft_id = ?",
    )
    .get(draftId) as {
    revision: number;
    text: string;
    deleted_at: number | null;
    outgoing_snapshots: string;
  } | null;
  return (
    row && {
      revision: row.revision,
      text: row.text,
      deleted: row.deleted_at !== null,
      snapshots: (
        JSON.parse(row.outgoing_snapshots) as { requestId: string; state: string; text: string }[]
      ).map((s) => [s.requestId, s.state, s.text]),
    }
  );
};

/**
 * A later message has gone the whole way to its own turn, so one that an
 * earlier frame sent would have started by now.
 */
async function settled(h: Harness, socket: Pick<Harness, "send" | "frames"> = h) {
  const requestId = `probe-${crypto.randomUUID()}`;
  socket.send({ type: "chat_message", text: PROBE, requestId });
  await h.until(
    () => socket.frames.some((f) => f.type === "session_info" && f.requestId === requestId),
    "a later message to start",
  );
}

/** The accepted message's snapshot has left the draft: that write is not awaited by the frame that names the session. */
const consumed = (h: Harness, requestId = "request-ithaca") =>
  h.until(() => {
    const row = rowOf(h, "draft-ithaca");
    return row !== null && !row.snapshots.some(([id]) => id === requestId);
  }, "the accepted message to leave its draft");

/** voyage-1, started and now running a second turn. */
async function runningVoyage(h: Harness) {
  h.send({ type: "chat_message", text: "Sail for Ithaca", requestId: "r-1" });
  await h.until(() => h.held.starts.length === 1, "the first turn");
  h.held.release();
  await h.until(() => h.frames.some((f) => f.type === "result"), "the first result");
  h.send({ type: "chat_message", sessionId: "voyage-1", text: "Keep rowing", requestId: "r-2" });
  await h.until(() => h.held.starts.length === 2, "the resumed turn");
}

test("a combined send saves once and starts its turn with no other client frame; edits and other snapshots stay", async () => {
  const h = await harness();
  const hello = h.frames.find((f) => f.type === "server_hello");
  expect(hello).toMatchObject({ capabilities: { draftSaveAndSend: true } });
  h.send(
    combined({
      save: {
        text: "Then rest",
        snapshots: [
          {
            snapshotId: "s-held",
            requestId: "r-held",
            text: "Count the crew",
            fileIds: [],
            state: "held",
          },
          {
            snapshotId: "s-1",
            requestId: "request-ithaca",
            text: "Sail for Ithaca",
            fileIds: [],
            state: "dispatched",
          },
        ],
      },
    }),
  );
  await h.until(() => h.held.starts.length === 1, "the turn to start");
  expect(h.held.starts[0]!.prompt).toContain("Sail for Ithaca");
  expect(receipts(h.frames)).toEqual([
    {
      type: "draft_save_receipt",
      draftId: "draft-ithaca",
      requestId: "request-ithaca",
      status: 200,
      saved: { revision: 1, updatedAt: expect.any(Number) },
    },
  ]);
  // Saved, and not accepted yet: the message is recoverable from its snapshot.
  expect(rowOf(h, "draft-ithaca")).toEqual({
    revision: 1,
    text: "Then rest",
    deleted: false,
    snapshots: [
      ["r-held", "held", "Count the crew"],
      ["request-ithaca", "dispatched", "Sail for Ithaca"],
    ],
  });
  // Typed while the acceptance is out.
  const edit = await h.call("/api/drafts/draft-ithaca", {
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": "1", "idempotency-key": "edit-1" },
    body: JSON.stringify({ sessionId: null, text: "Then rest a while", attachmentIds: [] }),
  });
  expect(edit.status).toBe(200);
  h.held.release();
  await h.until(() => h.frames.some((f) => f.type === "session_info"), "the acceptance");
  expect(h.frames.find((f) => f.type === "session_info")).toMatchObject({
    requestId: "request-ithaca",
    sessionId: "voyage-1",
  });
  await consumed(h);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({
    text: "Then rest a while",
    deleted: false,
    snapshots: [["r-held", "held", "Count the crew"]],
  });
  // The receipt came before anything about the message.
  const order = h.frames.flatMap((f) =>
    f.type === "draft_save_receipt" || f.type === "session_info" ? [f.type] : [],
  );
  expect(order).toEqual(["draft_save_receipt", "session_info"]);
  expect(h.held.starts).toHaveLength(1);
});

test("a combined send into a running chat is queued, and its draft is consumed when it is", async () => {
  const h = await harness();
  await runningVoyage(h);
  h.send(combined({ sessionId: "voyage-1", requestId: "r-3", text: "Then the Sirens" }));
  await h.until(
    () =>
      h.frames.some((f) => f.type === "status" && f.status === "queued" && f.requestId === "r-3"),
    "the queued acceptance",
  );
  expect(receipts(h.frames, "r-3")).toMatchObject([{ status: 200, saved: { revision: 1 } }]);
  await consumed(h, "r-3");
  expect(rowOf(h, "draft-ithaca")).toMatchObject({ deleted: true, snapshots: [] });
  expect(h.held.starts).toHaveLength(2);
  h.held.release();
  await h.until(() => h.held.starts.length === 3, "the queued turn");
  expect(h.held.starts[2]!.prompt).toContain("Then the Sirens");
});

test("a combined send for a deleted chat is refused whole, new or repeated, and starts nothing", async () => {
  const h = await harness();
  await runningVoyage(h);
  h.held.release();
  await h.until(() => h.frames.filter((f) => f.type === "result").length === 2, "the chat to rest");
  seedServingDb(h.t.app.db, (seeding) => {
    seeding.run(
      "INSERT INTO chat_lifecycles (id, kind, principal_id, generation, operation_id, retired_at) SELECT 'gone', 'session', id, 2, 'delete-1', 1 FROM principals LIMIT 1",
    );
    seeding.run(
      "INSERT INTO chat_retired_identities (kind, id, lifecycle_id) VALUES ('session', 'voyage-1', 'gone')",
    );
  });
  const frame = combined({ sessionId: "voyage-1", requestId: "r-late", text: "Row on" });
  for (const count of [1, 2]) {
    h.send(frame);
    await h.until(() => receipts(h.frames, "r-late").length === count, "the refusal");
  }
  for (const receipt of receipts(h.frames, "r-late"))
    expect(receipt).toMatchObject({ status: 410, error: { error: "DRAFT_CHAT_RETIRED" } });
  await settled(h);
  expect(h.held.starts).toHaveLength(2);
  expect(rowOf(h, "draft-ithaca")).toBeNull();
});

test("a saved combined send whose message is refused keeps the message in its snapshot", async () => {
  const h = await harness();
  const stored = await h.call("/api/drafts/draft-ithaca/files", {
    method: "POST",
    headers: {
      "content-type": "image/png",
      "idempotency-key": "f-1",
      "x-file-name": "harbour.png",
    },
    body: PNG,
  });
  expect(stored.status).toBe(201);
  const { fileId, path } = (await stored.json()) as { fileId: string; path: string };
  rmSync(join(h.t.brainPath, path), { force: true });
  // Everything the save checks holds; the chat path finds the original gone.
  h.send(
    combined({
      save: {
        snapshots: [
          {
            snapshotId: "s-1",
            requestId: "request-ithaca",
            text: "Sail for Ithaca",
            fileIds: [fileId],
            state: "dispatched",
          },
        ],
      },
      message: {
        attachmentRefs: [{ kind: "attachment", fileId }],
        attachments: [{ data: PNG_BASE64, mediaType: "image/png", fileId }],
      },
    }),
  );
  await h.until(
    () => h.frames.some((f) => f.type === "error" && f.requestId === "request-ithaca"),
    "the refusal",
  );
  expect(receipts(h.frames)).toMatchObject([{ status: 200, saved: { revision: 1 } }]);
  expect(h.held.starts).toHaveLength(0);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({
    revision: 1,
    deleted: false,
    snapshots: [["request-ithaca", "dispatched", "Sail for Ithaca"]],
  });
});

test("a combined send the host cannot store as asked stores nothing and starts nothing", async () => {
  const h = await harness();
  const mine = {
    snapshotId: "s-1",
    requestId: "request-ithaca",
    text: "Sail for Ithaca",
    fileIds: [],
    state: "dispatched",
  };
  const image = { data: PNG_BASE64, mediaType: "image/png" };
  const cases: [string, Combined, number, string][] = [
    ["no precondition", { ifMatch: null }, 428, "DRAFT_PRECONDITION_REQUIRED"],
    ["no snapshots", { save: { snapshots: undefined } }, 400, "DRAFT_INVALID"],
    [
      "another message's snapshot",
      { save: { snapshots: [{ ...mine, requestId: "r-other" }] } },
      400,
      "DRAFT_INVALID",
    ],
    ["held", { save: { snapshots: [{ ...mine, state: "held" }] } }, 400, "DRAFT_INVALID"],
    ["returned", { save: { snapshots: [{ ...mine, state: "returned" }] } }, 400, "DRAFT_INVALID"],
    ["other text", { message: { text: "Sail for Troy" } }, 400, "DRAFT_INVALID"],
    ["another chat", { message: { sessionId: "voyage-9" } }, 400, "DRAFT_INVALID"],
    [
      "a file its snapshot does not hold",
      { message: { attachmentRefs: [{ kind: "attachment", fileId: crypto.randomUUID() }] } },
      400,
      "DRAFT_INVALID",
    ],
    ["an image no snapshot names", { message: { attachments: [image] } }, 400, "DRAFT_INVALID"],
    [
      "a revision of the client's own",
      { message: { draftRef: { draftId: "draft-ithaca", revision: 1 } } },
      400,
      "DRAFT_INVALID",
    ],
    [
      "a file nobody uploaded",
      { save: { fileIds: [crypto.randomUUID()] } },
      400,
      "ATTACHMENT_INVALID",
    ],
    ["a draft that is not there", { ifMatch: 3 }, 404, "DRAFT_NOT_FOUND"],
    ["a key no PUT takes", { key: "send/1" }, 400, "DRAFT_INVALID"],
  ];
  for (const [i, [what, change]] of cases.entries()) {
    h.send(combined(change));
    await h.until(() => receipts(h.frames).length === i + 1, `an answer: ${what}`);
  }
  await settled(h);
  expect(
    receipts(h.frames).map((r, i) => [cases[i]![0], r.status, r.error?.error, r.saved]),
  ).toEqual(cases.map(([what, , status, error]) => [what, status, error, undefined]));
  expect(h.held.starts).toHaveLength(0);
  expect(rowOf(h, "draft-ithaca")).toBeNull();
});

test("a stale, full or deleted draft refuses a combined send as its PUT would", async () => {
  const h = await harness();
  const body = { sessionId: null, text: "Leave Troy", attachmentIds: [] };
  expect((await h.put("draft-ithaca", 0, "a-1", body)).status).toBe(200);
  expect((await h.put("draft-ithaca", 1, "a-2", { ...body, text: "Leave now" })).status).toBe(200);
  h.send(combined({ ifMatch: 1 }));
  await h.until(() => receipts(h.frames).length === 1, "the conflict");
  const stale = await h.put("draft-ithaca", 1, "a-3", body);
  expect(receipts(h.frames)[0]).toMatchObject({ status: 409 });
  expect(receipts(h.frames)[0]!.error).toEqual((await stale.json()) as never);
  expect(receipts(h.frames)[0]!.error).toMatchObject({
    error: "DRAFT_CONFLICT",
    current: { revision: 2, text: "Leave now" },
  });

  // Another draft of the same chat already holds every snapshot the chat may have.
  const limit = SESSION_DRAFT_LIMITS.maxOutgoingSnapshots!;
  const full = await h.call("/api/drafts/draft-held", {
    method: "PUT",
    headers: { "content-type": "application/json", "if-match": "0", "idempotency-key": "held-1" },
    body: JSON.stringify({
      sessionId: "voyage-1",
      text: "",
      attachmentIds: [],
      snapshots: Array.from({ length: limit }, (_, i) => ({
        snapshotId: `h-${i}`,
        requestId: `h-${i}`,
        text: "Wait",
        fileIds: [],
        state: "held",
      })),
    }),
  });
  expect(full.status).toBe(200);
  h.send(combined({ draftId: "draft-full", requestId: "r-full", sessionId: "voyage-1" }));
  await h.until(() => receipts(h.frames, "r-full").length === 1, "the full chat");
  expect(receipts(h.frames, "r-full")[0]).toMatchObject({
    status: 409,
    error: { error: "DRAFT_OUTGOING_FULL", limit },
  });

  expect(
    (await h.call("/api/drafts/draft-ithaca", { method: "DELETE", headers: { "if-match": "2" } }))
      .status,
  ).toBe(204);
  h.send(combined({ ifMatch: 2, requestId: "r-gone", key: "gone-1" }));
  await h.until(() => receipts(h.frames, "r-gone").length === 1, "the tombstone");
  expect(receipts(h.frames, "r-gone")[0]).toMatchObject({
    status: 410,
    error: { error: "DRAFT_DELETED" },
  });
  await settled(h);
  expect(h.held.starts).toHaveLength(0);
});

test("a conflict too large for a frame says so, and the draft is read whole, images included", async () => {
  const h = await harness();
  // Two images of 300 kB: over the frame bound as base64, well inside an image's own.
  const large = new Uint8Array(300_000);
  large.set(PNG);
  const ids: string[] = [];
  for (const key of ["u-1", "u-2"]) {
    large[20] = ids.length;
    const stored = await h.call("/api/drafts/draft-ithaca/attachments", {
      method: "POST",
      headers: { "content-type": "image/png", "idempotency-key": key },
      body: large.slice(),
    });
    ids.push(((await stored.json()) as { attachmentId: string }).attachmentId);
  }
  const body = { sessionId: null, text: "The harbour, twice", attachmentIds: ids };
  expect((await h.put("draft-ithaca", 0, "a-1", body)).status).toBe(200);
  h.send(combined());
  await h.until(() => receipts(h.frames).length === 1, "the conflict");
  const [conflict] = receipts(h.frames);
  expect(conflict).toMatchObject({
    status: 409,
    error: { error: "DRAFT_CONFLICT" },
    currentOmitted: true,
  });
  expect(conflict!.error).not.toHaveProperty("current");
  const whole = await (await h.call("/api/drafts/draft-ithaca")).text();
  expect(whole.length).toBeGreaterThan(MAX_WS_MESSAGE_BYTES);
  const draft = JSON.parse(whole) as { attachments: { attachmentId: string; bytes: string }[] };
  expect(draft.attachments.map((a) => a.attachmentId)).toEqual(ids);
  expect(draft.attachments.map((a) => Buffer.from(a.bytes, "base64").byteLength)).toEqual([
    300_000, 300_000,
  ]);
  expect(h.held.starts).toHaveLength(0);
});

test("a combined send repeated at once, on two sockets, saves once and starts one turn", async () => {
  const h = await harness();
  const other = await h.connect();
  h.send(combined());
  other.send(combined());
  h.send(combined());
  await h.until(
    () => receipts(h.frames).length === 2 && receipts(other.frames).length === 1,
    "an answer to each copy",
  );
  await h.until(() => h.held.starts.length > 0, "the turn");
  await settled(h);
  await settled(h, other);
  const answers = [...receipts(h.frames), ...receipts(other.frames)];
  expect(answers.map((r) => [r.status, r.saved?.revision])).toEqual([
    [200, 1],
    [200, 1],
    [200, 1],
  ]);
  expect(answers.filter((r) => r.repeated)).toHaveLength(2);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({ revision: 1 });
  expect(h.held.starts).toHaveLength(1);

  // After the acceptance consumed the draft, on a socket that replaced the first.
  h.held.release();
  await h.until(
    () => h.frames.some((f) => f.type === "session_info" && f.requestId === "request-ithaca"),
    "the acceptance",
  );
  await consumed(h);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({ deleted: true });
  const next = await h.connect();
  next.send(combined());
  await h.until(() => receipts(next.frames).length === 1, "the repeat");
  await settled(h, next);
  expect(receipts(next.frames)).toMatchObject([
    { status: 200, saved: { revision: 1 }, repeated: true },
  ]);
  expect(h.held.starts).toHaveLength(1);
});

test("a repeat that changes any field of the message is refused, though its draft is the same", async () => {
  const h = await harness();
  h.send(combined());
  await h.until(() => h.held.starts.length === 1, "the turn");
  const changes: Combined[] = [
    { message: { thinkingLevel: "high" } },
    { message: { source: "typed" } },
    { key: "send-2" },
    { save: { text: "Then rest" } },
  ];
  for (const change of changes) h.send(combined(change));
  await h.until(() => receipts(h.frames).length === 1 + changes.length, "each refusal");
  expect(
    receipts(h.frames)
      .slice(1)
      .map((r) => [r.status, r.error?.error]),
  ).toEqual(changes.map(() => [409, "DRAFT_KEY_REUSED"]));
  await settled(h);
  expect(h.held.starts).toHaveLength(1);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({ revision: 1, text: "" });
});

test("a save stored without its message is no leave to send it: over HTTP, or handed over by an earlier save", async () => {
  const h = await harness();
  const command = combined();
  const put = await h.call("/api/drafts/draft-ithaca", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": "0",
      "idempotency-key": command.idempotencyKey,
    },
    body: JSON.stringify(command.save),
  });
  expect(put.status).toBe(200);
  // The lost command's save was asked for again over HTTP; the command itself comes late.
  h.send(command);
  await h.until(() => receipts(h.frames).length === 1, "the late command");
  expect(receipts(h.frames)[0]).toMatchObject({
    status: 409,
    error: { error: "DRAFT_KEY_REUSED" },
  });
  // Another key at the current revision: the snapshot is already dispatched, so perhaps sent.
  h.send(combined({ key: "send-2", ifMatch: 1 }));
  await h.until(() => receipts(h.frames).length === 2, "the second hand-over");
  expect(receipts(h.frames)[1]).toMatchObject({ status: 400, error: { error: "DRAFT_INVALID" } });
  await settled(h);
  expect(h.held.starts).toHaveLength(0);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({
    revision: 1,
    snapshots: [["request-ithaca", "dispatched", "Sail for Ithaca"]],
  });
});

test("a host that stopped between the save and the message sends it for nobody, and keeps it", async () => {
  const h = await harness();
  const command = combined();
  // What the stopped host left: the committed save of this very command, and no turn.
  const stopped = createDraftStore(h.t.app.db);
  const input = {
    ifMatch: command.ifMatch!,
    idempotencyKey: command.idempotencyKey,
    ...(command.save as { sessionId: null; text: string; attachmentIds: string[] }),
  };
  seedServingDb(h.t.app.db, () =>
    stopped.saveForSend(h.principalId, "draft-ithaca", input as never, {
      requestId: "request-ithaca",
      command: JSON.stringify([command.ifMatch, command.save, command.message]),
    }),
  );
  const next = await h.connect();
  next.send(command);
  await h.until(() => receipts(next.frames).length === 1, "the repeat");
  await settled(h, next);
  expect(receipts(next.frames)).toMatchObject([
    { status: 200, saved: { revision: 1 }, repeated: true },
  ]);
  expect(h.held.starts).toHaveLength(0);
  expect(rowOf(h, "draft-ithaca")).toMatchObject({
    revision: 1,
    snapshots: [["request-ithaca", "dispatched", "Sail for Ithaca"]],
  });
  // No dispatch evidence at all, and the repeat's own receipt aged out: still nothing is sent.
  seedServingDb(h.t.app.db, (db) =>
    db.query("DELETE FROM session_draft_receipts WHERE draft_id = 'draft-ithaca'").run(),
  );
  next.send(command);
  await h.until(() => receipts(next.frames).length === 2, "the repeat without evidence");
  expect(receipts(next.frames)[1]).toMatchObject({
    status: 409,
    error: { error: "DRAFT_CONFLICT", current: { revision: 1 } },
  });
  await settled(h, next);
  expect(h.held.starts).toHaveLength(0);
});

test("a socket that closes after its combined send still gets one turn; the next socket learns the save only", async () => {
  const h = await harness();
  const lost = await h.connect();
  lost.send(combined());
  lost.close();
  await h.until(() => h.held.starts.length === 1, "the turn of the closed socket");
  const next = await h.connect();
  next.send(combined());
  await h.until(() => receipts(next.frames).length === 1, "the repeat");
  expect(receipts(next.frames)[0]).toMatchObject({ status: 200, repeated: true });
  await settled(h, next);
  expect(h.held.starts).toHaveLength(1);
});

test("a login revoked before the save stores nothing and starts nothing", async () => {
  const h = await harness();
  // The row only: this socket has not been told yet.
  seedServingDb(h.t.app.db, (db) => revokePrincipal(db, h.principalId, Date.now()));
  h.send(combined());
  await h.until(() => receipts(h.frames).length === 1, "the refusal");
  expect(receipts(h.frames)[0]).toMatchObject({ status: 401, error: { authRequired: true } });
  expect(h.held.starts).toHaveLength(0);
  expect(rowOf(h, "draft-ithaca")).toBeNull();
});

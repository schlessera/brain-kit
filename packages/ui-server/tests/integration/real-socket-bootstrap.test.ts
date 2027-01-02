/**
 * What a connection's hello asks for (#6278), over a real socket: each request
 * is answered, metered, refused and cleaned up as a frame of its own, and
 * `explicitResume=1` stops only the history nobody asked for.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { until } from "../../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../../src/agent/backend";
import { createUiDb } from "../../src/db/client.js";
import { createPrincipal, isUsablePrincipal, resolvePrincipal } from "../../src/db/principals.js";
import { createInboxStore } from "../../src/inbox/store.js";
import { createInboxStream } from "../../src/inbox/stream.js";
import { createRecordingObservability } from "../../src/observability/index";
import { createWsHandlers } from "../../src/ws/connection.js";
import { principalKey as answerQueueKey } from "../../src/principal-key.js";
import { WsHost } from "../../src/ws/host.js";
import { createSessionCatalog } from "../../src/ws/session-catalog.js";
import { makeFakeBackend, resultFrame } from "../helpers/fake-backend";
import { createFixtureApp } from "../helpers/native-app-fixture.js";
import { testServerConfig } from "../helpers/test-config";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A host whose one chat, `raft`, streams until `end`. */
async function host(env: Record<string, string> = {}) {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-bootstrap-"));
  cleanups.push(() => rmSync(brain, { recursive: true, force: true }));
  const turn = {
    say: (_text: string) => {},
    end: () => {},
    said: "",
    /** While set, the backend has sent its result but has not returned. */
    leave: null as Promise<void> | null,
  };
  /** While set, history reads wait. */
  const reads: { hold: Promise<void> | null; count: number; fail?: boolean } = {
    hold: null,
    count: 0,
  };
  const backend = makeFakeBackend({
    id: "fake",
    startTurn: async ({ bridge }) => {
      bridge.emit({ type: "session_info", sessionId: "raft", isNew: true });
      turn.say = (text) => {
        turn.said += text;
        bridge.emit({ type: "text_delta", text });
      };
      const asked = bridge.askUser!("ask-1", [
        {
          question: "Bind me to the mast?",
          header: "Mast",
          multiSelect: false,
          options: [
            { label: "Yes", description: "Tight" },
            { label: "No", description: "Loose" },
          ],
        },
      ]);
      asked.catch(() => {});
      await new Promise<void>((resolve) => (turn.end = resolve));
      bridge.emit(resultFrame("raft"));
      await turn.leave;
    },
    getHistory: async () => {
      reads.count++;
      await reads.hold;
      if (reads.fail) throw new Error("The scroll is wet");
      return [
        { role: "user", content: "Row", toolCalls: [] },
        { role: "assistant", content: turn.said, toolCalls: [] },
      ];
    },
  });
  const observability = createRecordingObservability();
  const app = await createFixtureApp({
    config: testServerConfig({ brain, db: ":memory:" }, env),
    dbPath: ":memory:",
    observability,
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  cleanups.push(() => app.close());
  cleanups.push(() => turn.end());
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
    websocket: app.websocket,
  });
  cleanups.push(() => server.stop(true));
  const start = async () => {
    const first = await peer(server.port!);
    first.socket.send(JSON.stringify({ type: "chat_message", text: "Row" }));
    await until(() => first.of("ask_user_request").length > 0, "the running turn");
    turn.say("Past the Sirens");
    await until(() => first.of("text_delta").length > 0, "its text");
    return first;
  };
  return { app, port: server.port!, turn, reads, start };
}

async function peer(port: number, query = "") {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`);
  cleanups.push(() => socket.close());
  const frames: ServerMessage[] = [];
  socket.onmessage = (event) => {
    const parsed = parseServerMessage(String(event.data));
    if (!parsed.ok) throw new Error(parsed.error);
    frames.push(parsed.message);
  };
  await until(() => frames.some((frame) => frame.type === "server_hello"), "the greeting");
  const of = <T extends ServerMessage["type"]>(type: T) =>
    frames.filter((frame): frame is Extract<ServerMessage, { type: T }> => frame.type === type);
  const [greeting] = of("server_hello");
  const say = (msg: object) => socket.send(JSON.stringify(msg));
  return {
    socket,
    frames,
    of,
    say,
    greeting: greeting!,
    hello: (requests: object[], principalKey = greeting!.principalKey) =>
      say({
        type: "client_hello",
        protocolRev: 5,
        capabilities: { inboxCatchUp: true, sessionSafetyHistory: true },
        bootstrap: { principalKey, requests },
      }),
    /** Everything sent so far has been answered. */
    async settled() {
      const probeId = `p${frames.length}`;
      say({ type: "ping", probeId });
      await until(() => of("pong").some((pong) => pong.probeId === probeId), "the pong");
    },
  };
}

const RESUME = { type: "session_resume", sessionId: "raft" };
const EVERYTHING = [
  RESUME,
  { type: "activity_subscribe", view: "session", sessionId: "raft" },
  { type: "inbox_subscribe", view: "actions" },
  { type: "inbox_subscribe", view: "queue" },
  { type: "safety_read", version: 1, requestId: "read-1", target: { sessionId: "raft" } },
];
/** The turn a `session_info` names. Read as text: Bun writes a matcher into the object it matched. */
const turnOf = (info: ServerMessage | undefined) => {
  const { sessionId, turnId } = info as { sessionId?: string; turnId?: string };
  expect(sessionId).toBe("raft");
  if (!turnId) throw new Error(`no turn in ${JSON.stringify(info)}`);
  return turnId;
};
const transcript = (frames: ServerMessage[]) => {
  let text = "";
  for (const frame of frames)
    if (frame.type === "session_history") text = String(frame.messages.at(-1)?.content ?? "");
    else if (frame.type === "text_delta" && frame.sessionId === "raft") text += frame.text;
  return text;
};

test("one hello mid-turn: one replay, the turn, its card and every subscription, and the turn goes on", async () => {
  const { port, turn, reads, start } = await host();
  await start();
  const client = await peer(port, "?explicitResume=1");
  expect(client.greeting.capabilities).toMatchObject({ helloBootstrap: true, inboxCatchUp: true });
  client.hello(EVERYTHING);
  await until(
    () =>
      client.of("session_history").length > 0 &&
      client.of("inbox_snapshot").length === 2 &&
      client.of("activity_snapshot").length > 0 &&
      [...client.of("safety_history"), ...client.of("safety_unavailable")].length > 0,
    "every answer",
  );
  await client.settled();
  expect(client.of("session_history")).toHaveLength(1);
  expect(reads.count).toBe(1);
  expect(client.of("inbox_snapshot").map((frame) => frame.view)).toEqual(["actions", "queue"]);
  const turnId = turnOf(client.of("session_info")[0]);
  const live = client.of("status").filter((frame) => frame.sessionId === "raft");
  expect(live.length).toBeGreaterThan(0);
  for (const status of live) expect(status).toMatchObject({ status: "thinking", turnId });
  expect(
    new Set(client.of("ask_user_request").map((frame) => frame.questions[0]!.question)),
  ).toEqual(new Set(["Bind me to the mast?"]));
  // The last card follows the replay, which would otherwise draw over it.
  const at = (type: string) => client.frames.findLastIndex((frame) => frame.type === type);
  expect(at("ask_user_request")).toBeGreaterThan(at("session_history"));
  turn.say(", wax in every ear");
  turn.end();
  await until(() => client.of("result").length > 0, "the result");
  expect(transcript(client.frames)).toBe("Past the Sirens, wax in every ear");
  expect(client.of("error")).toEqual([]);
});

test("the flag stops the unasked history alone; without it, or with another value, all is as before", async () => {
  const { port, start } = await host();
  await start();
  for (const [query, histories] of [
    ["", 1],
    ["?explicitResume=0", 1],
    ["?explicitResume=true", 1],
    ["?explicitResume=1", 0],
  ] as const) {
    const client = await peer(port, query);
    await until(() => client.of("ask_user_request").length > 0, `the card for ${query}`);
    await client.settled();
    expect(client.of("session_history"), query).toHaveLength(histories);
    expect(client.of("session_info")[0], query).toMatchObject({ sessionId: "raft" });
    expect(client.of("status").at(-1), query).toMatchObject({ status: "thinking" });
    client.socket.close();
  }
});

test("a bad request is refused alone, and only a first hello for this login runs any", async () => {
  const { port, start } = await host();
  await start();
  const client = await peer(port, "?explicitResume=1");
  client.hello([
    { type: "chat_message", text: "Row back" },
    { type: "inbox_subscribe", view: "actions", runId: "untrusted-run" },
    { type: "session_resume" },
    { type: "inbox_subscribe", view: "queue" },
  ]);
  await until(() => client.of("inbox_snapshot").length > 0, "the good one");
  await client.settled();
  expect(client.of("error").map((frame) => frame.code)).toEqual([
    "PARSE_ERROR",
    "PARSE_ERROR",
    "PARSE_ERROR",
  ]);
  expect(client.of("inbox_snapshot").map((frame) => frame.view)).toEqual(["queue"]);
  client.hello(EVERYTHING);
  await client.settled();
  expect(client.of("session_history"), "SECOND_HELLO").toEqual([]);
  expect(client.of("inbox_snapshot"), "SECOND_HELLO").toHaveLength(1);

  const other = await peer(port, "?explicitResume=1");
  other.hello(EVERYTHING, "circe");
  await other.settled();
  for (const type of ["session_history", "inbox_snapshot", "activity_snapshot", "error"] as const)
    expect(other.of(type), `OTHER_LOGIN ${type}`).toEqual([]);
  // The connection itself works, and nothing keeps it from asking.
  other.say(RESUME);
  await until(() => other.of("session_history").length > 0, "its own resume");
});

test("too many requests refuse the hello, and the frame budget counts each one", async () => {
  const { port } = await host({ BRAIN_UI_WS_RATE: "0.001", BRAIN_UI_WS_BURST: "3" });
  const client = await peer(port);
  const inbox = { type: "inbox_subscribe", view: "queue" };
  // The hello is one frame, so two of its three requests are left.
  client.hello([inbox, inbox, inbox]);
  await until(() => client.of("error").length > 0, "the refusal");
  expect(client.of("error").map((frame) => frame.code)).toEqual(["RATE_LIMITED"]);
  expect(client.of("inbox_snapshot")).toHaveLength(2);

  const many = await peer((await host()).port);
  many.hello(Array.from({ length: 9 }, () => inbox));
  await until(() => many.of("error").length > 0, "the refusal of the hello");
  expect(many.of("error").map((frame) => frame.code)).toEqual(["PARSE_ERROR"]);
  expect(many.of("inbox_snapshot")).toEqual([]);
});

test("a socket lost during its bootstrap leaves nothing subscribed, and the next one is whole", async () => {
  const { app, port, reads, start } = await host();
  await start();
  let release = () => {};
  reads.hold = new Promise((resolve) => (release = resolve));
  const lost = await peer(port, "?explicitResume=1");
  lost.hello(EVERYTHING);
  await until(() => reads.count === 1 && lost.of("inbox_snapshot").length === 2, "a held replay");
  expect(app.wsHost.inbox!.subscriptionCount()).toBe(2);
  lost.socket.close();
  await until(() => app.wsHost.inbox!.subscriptionCount() === 0, "the cleanup");
  release();
  reads.hold = null;
  const next = await peer(port, "?explicitResume=1");
  next.hello(EVERYTHING);
  await until(() => next.of("session_history").length > 0, "the replay");
  await next.settled();
  expect(next.of("session_history")).toHaveLength(1);
  expect(lost.of("session_history")).toEqual([]);
});

test("a login revoked before or between its requests gets none of the rest", async () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const stream = createInboxStream(createInboxStore(db), db);
  cleanups.push(() => stream.close());
  const backend = makeFakeBackend({ id: "fake" });
  const wsHost = new WsHost({
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    inbox: stream,
    isPrincipalValid: (p) => {
      const row = resolvePrincipal(db, p.id);
      return row !== null && isUsablePrincipal(row, Date.now());
    },
  });
  cleanups.push(() => wsHost.close());
  for (const allowed of [0, 1, 2]) {
    const principal = createPrincipal(db, {
      authMethod: "password",
      label: "Telemachus",
      ttlSeconds: 3600,
    });
    const revoke = () => db.query("DELETE FROM principals WHERE id = ?").run(principal.id);
    const types: string[] = [];
    const ws = {
      raw: {},
      close() {},
      send(data: string) {
        const { type } = JSON.parse(data);
        if (type !== "inbox_snapshot") return;
        types.push(type);
        if (types.length === allowed) revoke();
      },
    };
    const handlers = createWsHandlers(wsHost, principal);
    await handlers.onOpen(new Event("open"), ws);
    if (allowed === 0) revoke();
    handlers.onMessage(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "client_hello",
          protocolRev: 5,
          bootstrap: {
            principalKey: answerQueueKey(principal.id),
            requests: [
              { type: "inbox_subscribe", view: "actions" },
              { type: "inbox_subscribe", view: "queue" },
              { type: "inbox_subscribe", view: "actions" },
            ],
          },
        }),
      }),
      ws,
    );
    await Bun.sleep(0);
    expect(types, `revoked after ${allowed}`).toHaveLength(allowed);
  }
});

test("a history that cannot be read is followed by the turn that still runs", async () => {
  const { port, turn, reads, start } = await host();
  const sender = await start();
  const client = await peer(port, "?explicitResume=1");
  await until(() => client.of("ask_user_request").length > 0, "the card");
  await client.settled();
  // The turn the host gave the sender is the one this connection is told about.
  const turnId = turnOf(sender.of("session_info")[0]);
  expect(turnOf(client.of("session_info")[0])).toBe(turnId);
  const told = client.of("status").length;
  reads.fail = true;
  client.hello([RESUME]);
  await until(() => client.of("error").length > 0, "the failed read");
  await client.settled();
  expect(client.of("error").map((frame) => frame.code)).toEqual(["SESSION_LOAD_ERROR"]);
  expect(client.of("status").slice(told)).toEqual([
    expect.objectContaining({ status: "thinking", sessionId: "raft", turnId }),
  ]);
  const at = (type: string) => client.frames.findLastIndex((frame) => frame.type === type);
  expect(at("status")).toBeGreaterThan(at("error"));
  const closed = client.of("status").length;
  let leave = () => {};
  turn.leave = new Promise((resolve) => (leave = resolve));
  cleanups.push(() => leave());
  turn.say(", past Scylla");
  turn.end();
  await until(() => client.of("result").length > 0, "the result");
  await client.settled();
  // Neither the result nor a pong is the end of the turn: the host still waits for the backend.
  expect(client.of("status").slice(closed)).toEqual([]);
  leave();
  await until(
    () =>
      client
        .of("status")
        .some(
          (frame) =>
            frame.hostTurnComplete === true &&
            frame.sessionId === "raft" &&
            frame.turnId === turnId,
        ),
    () => `the completion of ${turnId}, after ${JSON.stringify(client.of("status").slice(closed))}`,
  );
  await client.settled();
  expect(client.of("status").slice(closed)).toEqual([
    { type: "status", status: "idle", hostTurnComplete: true, sessionId: "raft", turnId },
  ]);
  // The next read succeeds and finds no turn.
  reads.fail = false;
  const ended = client.of("status").length;
  client.say(RESUME);
  await until(() => client.of("session_history").length > 0, "the history");
  await client.settled();
  expect(client.of("session_history")).toHaveLength(1);
  expect(transcript(client.of("session_history"))).toBe("Past the Sirens, past Scylla");
  expect(client.of("status").slice(ended)).toEqual([
    { type: "status", status: "idle", detail: "Session loaded", sessionId: "raft" },
  ]);
  expect(client.of("error")).toHaveLength(1);
});

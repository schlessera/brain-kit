/**
 * A new chat is announced before its catalog row commits, so its owner's first reads can arrive ahead of the row
 * (#6829): the network grants, the Google read grants and the Google inverses over HTTP, and `safety_read` over the
 * chat's WebSocket. Each waits for the one write that creates the row and then asks its access checks again.
 *
 * The app is `createApp`'s own, on a file database with its real write worker. The barrier holds that worker, and the
 * test releases it, never an answer: every read below has been sent, and the row is still uncommitted, when it opens.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { generateSignedCookie } from "hono/cookie";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createPrincipal, type Principal } from "../src/db/principals";
import * as writeWorker from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { makeFakeBackend } from "./helpers/fake-backend";
import { heldWriter } from "./helpers/held-writer";
import { httpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed";
import { storageDeadlineClock } from "./helpers/storage-deadline-clock";

const VOYAGE = "ithaca-voyage",
  SETTLED = "hall-of-aeolus",
  LATER = "cattle-of-helios",
  UNKNOWN = "voyage-never-sailed";
const SECRET = "odysseus-first-reads-loopback-secret";
const ROUTES = ["network-grants", "google/read-grants", "google/inverses"] as const;
const REFUSED = {
  "network-grants": { status: 404, body: { error: "Session not found" } },
  "google/read-grants": { status: 404, body: { error: "Session unavailable." } },
  "google/inverses": { status: 404, body: { error: "Session unavailable." } },
};
type Frame = ServerMessage & Record<string, unknown>;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The app with a settled chat of the ship's, and a new one its backend names when `announce` is called. */
async function harbour() {
  let writer!: writeWorker.SqliteWriter;
  const open = writeWorker.openSqliteWriter;
  const opened = spyOn(writeWorker, "openSqliteWriter").mockImplementation((db, options) => {
    const made = open(db, options);
    if (db.filename.endsWith("ui.db")) writer = made;
    return made;
  });
  let name!: () => void, started!: () => void;
  const named = new Promise<void>((resolve) => (name = resolve)),
    underway = new Promise<void>((resolve) => (started = resolve));
  const backend = makeFakeBackend({
    id: "fixture",
    async startTurn({ bridge, signal }) {
      started();
      await named;
      bridge.emit({ type: "session_info", sessionId: VOYAGE, isNew: true, providerId: "fixture" });
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  });
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
    registry: createStaticBackendRegistry([backend], backend.id),
  }).finally(() => opened.mockRestore());
  cleanups.push(() => t.close());
  cleanups.push(() => t.app.cancelActiveTurns());
  const seed = <T>(change: (db: Database) => T) => seedServingDb(t.app.db, change);
  const ship = seed((db) =>
    createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 }),
  );
  const mentor = seed((db) =>
    createPrincipal(db, {
      authMethod: "delegated",
      createdBy: ship.id,
      label: "Mentor",
      ttlSeconds: 3600,
    }),
  );
  // The settled chat's first turn is recorded, bound and over, so its policy has a page to read.
  const writes = createGovernanceWrites(t.app.db, writer);
  await writes.safetyBegin({
    turnId: "winds",
    bindingId: "winds-binding",
    sessionId: null,
    principalId: ship.id,
    backendId: "claude",
    at: 0,
  });
  await writes.safetyReady("winds", "claude", 1);
  t.app.wsHost.catalog.persistSessionStub(SETTLED, "Winds", "fixture", "fixture", ship.id, "winds");
  await t.app.wsHost.catalog.settled!();
  await writes.bind("winds", SETTLED);
  await writes.safetyEnd("winds");

  const get = async (principal: Principal, session: string, route: string) => {
    const cookie = await generateSignedCookie("brain_ui_session", principal.id, SECRET);
    const response = await t.fetch(`/api/sessions/${session}/${route}`, {
      headers: { cookie: cookie.split(";")[0]! },
    });
    return { status: response.status, body: await response.json() };
  };
  const device = async (principal: Principal) => {
    const frames: Frame[] = [];
    const ws: WSContext = { send: (data: string) => frames.push(JSON.parse(data) as Frame) };
    const handlers = createWsHandlers(t.app.wsHost, principal);
    await handlers.onOpen(undefined as never, ws);
    const send = (frame: Record<string, unknown>) =>
      handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
    /** Every frame sent before now has reached its handler: the pong follows them. */
    const flush = async () => {
      const probeId = crypto.randomUUID();
      send({ type: "ping", probeId });
      await until(() => frames.some((f) => f.type === "pong" && f.probeId === probeId), "a pong");
    };
    send({ type: "client_hello", protocolRev: 5, capabilities: { sessionSafetyHistory: true } });
    await flush();
    const answerTo = (requestId: string) =>
      frames.find(
        (f) =>
          (f.type === "safety_history" || f.type === "safety_unavailable") &&
          f.requestId === requestId,
      );
    return {
      frames,
      send,
      flush,
      answerTo,
      close: () => handlers.onClose({ code: 1000 } as CloseEvent, ws),
      /** Sends a policy read; it has reached its handler once `flush` resolves. */
      ask(session: string) {
        const requestId = crypto.randomUUID();
        send({ type: "safety_read", version: 1, requestId, target: { sessionId: session } });
        return requestId;
      },
      async answer(requestId: string) {
        await until(() => answerTo(requestId) !== undefined, "the policy read's answer");
        return answerTo(requestId)!;
      },
    };
  };
  const deck = await device(ship);
  const held = await heldWriter(writer, t.app.db.filename);
  cleanups.push(() => held.close());

  deck.send({ type: "chat_message", text: "Set sail for Ithaca", requestId: "set-sail" });
  await underway;
  /** Holds the writer, then lets the backend name the chat: it is announced, and its row cannot commit. */
  const announce = async () => {
    await held.hold();
    const submitted = held.posted("commitSessionInfo");
    name();
    await until(() => deck.frames.some((f) => f.type === "session_info"), "the announcement");
    await submitted;
    expect(rows(), "THE_ROW_IS_NOT_COMMITTED").toBe(0);
  };
  const rows = () =>
    (
      t.app.db.query("SELECT COUNT(*) AS n FROM sessions WHERE id=?").get(VOYAGE) as {
        n: number;
      }
    ).n;
  // Reads that asked for the new chat's pending write, and reads already answered.
  let asked = 0,
    answered = 0;
  const catalog = t.app.wsHost.catalog,
    pendingSession = catalog.pendingSession;
  if (pendingSession)
    catalog.pendingSession = (id) => {
      if (id === VOYAGE) asked++;
      return pendingSession(id);
    };
  /**
   * The four first reads, each past the host's sign-in check and either waiting or answered when this resolves. A read
   * that does not wait is answered with the writer still held, and fails its test's own assertion.
   */
  const firstReads = async () => {
    asked = answered = 0;
    const answers = ROUTES.map((route) => get(ship, VOYAGE, route).finally(() => answered++));
    const policy = deck.ask(VOYAGE);
    await until(
      () => asked + answered + Number(deck.answerTo(policy) !== undefined) >= ROUTES.length + 1,
      "the first reads to arrive",
    );
    return { answers, policy };
  };
  return { t, ship, mentor, seed, get, device, deck, held, writer, announce, rows, firstReads };
}

/** A policy page without the ids a second read of the same state takes anew. */
const page = (frame: Frame) => {
  const { snapshotId: _snapshot, ...rest } = frame.page as Record<string, unknown>;
  return rest;
};
const byRoute = (answers: { status: number; body: unknown }[]) =>
  Object.fromEntries(ROUTES.map((route, index) => [route, answers[index]]));

/**
 * The answer, which arrives with the writer still held: a read that waits for the writer fails here by name. The
 * watchdog is shorter than the storage budget, so that budget cannot end such a wait unseen.
 */
async function atOnce<T>(label: string, answer: Promise<T>): Promise<T> {
  let arrived = false;
  void answer.then(() => (arrived = true));
  await until(() => arrived, `${label} to be answered while the writer is held`);
  return answer;
}

test("the owner's first reads of a new chat answer as they do once its row is committed", async () => {
  const h = await harbour();
  await h.announce();
  const { answers, policy } = await h.firstReads();
  h.held.release();

  const first = byRoute(await Promise.all(answers));
  const read = await h.deck.answer(policy);
  expect(
    Object.values(first).map((answer) => answer?.status),
    "FIRST_READS_ARE_ANSWERED",
  ).toEqual([200, 200, 200]);
  expect(read.type, "FIRST_POLICY_READ_IS_ANSWERED").toBe("safety_history");

  await h.t.app.wsHost.catalog.settled!();
  const later = await Promise.all(ROUTES.map((route) => h.get(h.ship, VOYAGE, route)));
  expect(first, "FIRST_READS_EQUAL_LATER_ONES").toEqual(byRoute(later));
  expect(page(read), "FIRST_POLICY_READ_EQUALS_A_LATER_ONE").toEqual(
    page(await h.deck.answer(h.deck.ask(VOYAGE))),
  );
});

test("a write submitted after the new chat's holds none of its first reads", async () => {
  const h = await harbour();
  await h.announce();
  // The hall's own hold queues behind the voyage's row, and is taken as soon as that row has committed.
  const later = await heldWriter(h.writer, h.t.app.db.filename);
  cleanups.push(() => later.close());
  const queued = later.posted("holdUntilReleased"),
    taken = later.hold();
  await queued;
  // Behind that hold, another chat's row, which cannot commit before the reads below are answered.
  h.t.app.wsHost.catalog.persistSessionStub(LATER, "Cattle", "fixture", "fixture", h.ship.id);
  const { answers, policy } = await h.firstReads();
  h.held.release();
  await taken;

  expect(
    (await atOnce("FIRST_READS", Promise.all(answers))).map((answer) => answer.status),
    "FIRST_READS_DO_NOT_WAIT_FOR_A_LATER_WRITE",
  ).toEqual([200, 200, 200]);
  expect((await h.deck.answer(policy)).type, "NOR_DOES_THE_POLICY_READ").toBe("safety_history");
});

test("while a new chat's write is pending, other chats answer at once and other accounts learn nothing", async () => {
  const h = await harbour();
  await h.announce();
  const loom = await h.device(h.mentor);
  const { answers } = await h.firstReads();
  // The settled chat has a row write of its own pending too, which its reads do not need.
  h.t.app.wsHost.catalog.persistSessionStub(SETTLED, "Winds", "fixture", "fixture", h.ship.id);
  for (const route of ROUTES) {
    const read = (label: string, principal: Principal, session: string) =>
      atOnce(`${label}:${route}`, h.get(principal, session, route));
    expect((await read("SETTLED_CHAT", h.ship, SETTLED)).status, `SETTLED_CHAT:${route}`).toBe(200);
    expect(await read("UNKNOWN_CHAT", h.ship, UNKNOWN), `UNKNOWN_CHAT:${route}`).toEqual(
      REFUSED[route],
    );
    expect(await read("OTHER_ACCOUNT", h.mentor, VOYAGE), `OTHER_ACCOUNT:${route}`).toEqual(
      await h.get(h.mentor, UNKNOWN, route),
    );
  }
  for (const [device, session, label] of [
    [h.deck, UNKNOWN, "UNKNOWN_CHAT_POLICY"],
    [loom, VOYAGE, "OTHER_ACCOUNTS_POLICY"],
  ] as const) {
    const requestId = device.ask(session);
    expect(await device.answer(requestId), label).toEqual({
      type: "safety_unavailable",
      version: 1,
      requestId,
      reason: "unavailable",
    } as never);
  }
  // The settled chat's policy, over the socket and over HTTP, needs none of the other chat's writes either.
  const hall = await atOnce("SETTLED_CHAT_POLICY", h.deck.answer(h.deck.ask(SETTLED)));
  expect(hall.type, "SETTLED_CHAT_POLICY").toBe("safety_history");
  const served = await atOnce("SETTLED_CHAT_POLICY_OVER_HTTP", h.get(h.ship, SETTLED, "safety"));
  expect(served.status, "SETTLED_CHAT_POLICY_OVER_HTTP").toBe(200);
  expect(page({ page: served.body } as never), "BOTH_SAY_THE_SAME").toEqual(page(hall));
  expect(h.rows(), "THE_WRITER_WAS_HELD_THROUGHOUT").toBe(0);
  h.held.release();
  expect(
    (await Promise.all(answers)).map((answer) => answer.status),
    "THE_OWNER_WAS_WAITING",
  ).toEqual([200, 200, 200]);
});

test("a login that ends while its first reads wait gets nothing the row would have given it", async () => {
  const h = await harbour();
  await h.announce();
  const { answers, policy } = await h.firstReads();
  h.held.elsewhere((other) =>
    other.query("UPDATE principals SET revoked_at=? WHERE id=?").run(Date.now(), h.ship.id),
  );
  h.held.release();
  expect(
    (await Promise.all(answers)).map((answer) => answer.status),
    "ENDED_LOGIN_IS_REFUSED",
  ).toEqual([401, 403, 403]);
  await h.t.app.wsHost.catalog.settled!();
  await h.deck.flush().catch(() => {});
  expect(h.rows(), "THE_ROW_COMMITTED").toBe(1);
  expect(h.deck.answerTo(policy), "ENDED_LOGIN_IS_SENT_NO_POLICY").toBeUndefined();
});

test("a socket that closes while its first policy read waits is sent nothing", async () => {
  const h = await harbour();
  await h.announce();
  const { answers, policy } = await h.firstReads();
  h.deck.close();
  const sent = h.deck.frames.length;
  h.held.release();
  await Promise.all(answers);
  // A second login reads the same chat after it: the first read's turn has passed.
  const home = await h.device(
    h.seed((db) =>
      createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 }),
    ),
  );
  expect((await home.answer(home.ask(VOYAGE))).type).toBe("safety_history");
  expect(h.deck.answerTo(policy), "CLOSED_SOCKET_IS_SENT_NO_POLICY").toBeUndefined();
  expect(h.deck.frames.length, "CLOSED_SOCKET_IS_SENT_NOTHING").toBe(sent);
});

/** What the four first reads say of a chat this host does not have. */
async function expectAbsent(
  h: Awaited<ReturnType<typeof harbour>>,
  { answers, policy }: Awaited<ReturnType<typeof h.firstReads>>,
  label: string,
) {
  expect(byRoute(await Promise.all(answers)), `${label}_READS_AS_UNKNOWN`).toEqual(REFUSED);
  const read = await h.deck.answer(policy);
  expect([read.type, read.reason], `${label}_POLICY_IS_UNAVAILABLE`).toEqual([
    "safety_unavailable",
    "unavailable",
  ]);
}

test("a chat deleted while its first reads wait answers as an unknown one", async () => {
  const h = await harbour();
  await h.announce();
  const reads = await h.firstReads();
  // The deletion's mark lands with the row itself, so no read can be answered between the two.
  h.held.elsewhere((other) => {
    other.run(
      `CREATE TRIGGER sink_the_voyage AFTER INSERT ON chat_session_owners WHEN NEW.session_id='${VOYAGE}' BEGIN
       INSERT INTO chat_lifecycles(id,kind,principal_id,generation,operation_id,retired_at)
         VALUES('sunk','session','${h.ship.id}',2,'sink-the-voyage',1);
       INSERT INTO chat_retired_identities(kind,id,lifecycle_id) VALUES('session','${VOYAGE}','sunk'); END`,
    );
  });
  h.held.release();
  await expectAbsent(h, reads, "DELETED_CHAT");
  expect(h.rows(), "THE_ROW_HAD_COMMITTED").toBe(1);
});

test("a new chat whose write fails answers as an unknown one, and its policy as unavailable", async () => {
  const h = await harbour();
  await h.announce();
  const reads = await h.firstReads();
  h.held.elsewhere((other) =>
    other.run(
      `CREATE TRIGGER refuse_the_voyage BEFORE INSERT ON sessions WHEN NEW.id='${VOYAGE}' BEGIN
       SELECT RAISE(ABORT,'Poseidon refuses the voyage'); END`,
    ),
  );
  h.held.release();
  await expectAbsent(h, reads, "REFUSED_WRITE");
  expect(h.rows(), "NO_ROW_WAS_STORED").toBe(0);
});

test("a write past the storage budget ends the wait, and later reads find the row once it lands", async () => {
  const h = await harbour();
  const clock = storageDeadlineClock({ manual: true });
  cleanups.push(() => clock.restore());
  await h.announce();
  const armed = clock.registered;
  const reads = await h.firstReads();
  await until(() => clock.registered >= armed + 4, "each first read to arm the storage budget");
  clock.expire();
  // The writer is still held: the budget alone ends each wait.
  await expectAbsent(h, reads, "OVERDUE_WRITE");
  expect(h.rows(), "THE_WRITER_WAS_STILL_HELD").toBe(0);

  h.held.release();
  await h.t.app.wsHost.catalog.settled!();
  const recovered = await h.firstReads();
  expect((await Promise.all(recovered.answers)).map((answer) => answer.status)).toEqual([
    200, 200, 200,
  ]);
  expect((await h.deck.answer(recovered.policy)).type).toBe("safety_history");
});

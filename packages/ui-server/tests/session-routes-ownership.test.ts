/**
 * The HTTP session reads answer only the chat's account (#5939), by the rule every WebSocket message acting on a
 * session asks (`mayActOnSession`, #5931): `GET /api/sessions/:id` reads another account's chat as an unknown session,
 * `GET /api/sessions` neither lists it nor names it as a listed chat's handoff source, and
 * `GET /api/sessions/:id/recovery` answers its 404. Each answer is compared with an unknown id's, field for field.
 *
 * The cast is #4594's and #5931's (`helpers/session-ownership-fixture.ts`): Odysseus on the ship and at Ithaca (one
 * account, two logins), Penelope as a proxy user and Mentor as a delegated agent (each its own account). The last test
 * goes through `createApp` itself, so the wiring that hands the rule to the routes is proven too.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createPrincipal } from "../src/db/principals";
import { principalAccount } from "../src/middleware/account-partition";
import * as recoveryModule from "../src/ws/recovery";
import { httpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  finishedChat,
  HISTORY,
  ownershipFixture,
  SESSION,
  singleAccountPair,
  startChat,
  UNKNOWN,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const EXCHANGE = {
  id: "count-the-suitors",
  command: "stats",
  prompt: "Stats",
  answer: [{ kind: "receipt", title: "Hall", rows: [{ k: "suitors", v: "108" }] }],
  context: "## Hall\nsuitors: 108",
};

/** What a replay says, without the turn ids the host joins onto it. */
const spoken = (messages: readonly { role: string; content: string }[]) =>
  messages.map(({ role, content }) => ({ role, content }));

/**
 * Everything an HTTP answer says: its status, its headers and its body, with every mention of `from` read as `to`.
 * `content-length` is dropped: it follows the id's own length, not what the answer says of it.
 */
async function said(response: Response, from = "", to = "") {
  const headers = Object.fromEntries(
    [...response.headers.entries()].filter(([name]) => name !== "content-length"),
  );
  const body = await response.text();
  return { status: response.status, headers, body: from ? body.replaceAll(from, to) : body };
}

test("another account's GET /api/sessions/:id reads as an unknown session, and nothing of the chat is read", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  expect(await finishedChat(f, ship, "Set sail for Ithaca"), "VOYAGE_ID").toBe(SESSION);
  // An exchange recorded in the chat: its replay would carry it.
  await ship.answer(
    { type: "local_exchange", sessionId: SESSION, exchange: EXCHANGE },
    (frames) => frames.some((x) => x.type === "local_exchange_result"),
    "the ship's exchange",
  );
  await f.host.catalog.settled?.();
  const reads = f.histories.filter((id) => id === SESSION).length;

  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const) {
    const foreign = await said(await outsider.get(`/sessions/${SESSION}`), SESSION, UNKNOWN);
    const unknown = await said(await outsider.get(`/sessions/${UNKNOWN}`));
    expect(unknown, `${label}_UNKNOWN_READ_IS_AN_EMPTY_HISTORY`).toEqual({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: UNKNOWN, messages: [], googleReadAnswers: [] }),
    });
    expect(foreign, `${label}_SESSION_READ_ANSWERED_AS_UNKNOWN`).toEqual(unknown);
  }
  expect(f.histories.filter((id) => id === SESSION).length, "FOREIGN_READ_READS_NO_HISTORY").toBe(
    reads,
  );
  expect(f.googleAsked, "FOREIGN_READ_ASKS_NO_GOOGLE_ANSWERS").not.toContain(SESSION);

  // Another login of the owner's account reads the chat, its exchange included.
  const own = await home.get(`/sessions/${SESSION}`);
  expect(own.status, "HOME_READ_STATUS").toBe(200);
  const body = (await own.json()) as { messages: { role: string; content: string }[] };
  expect(spoken(body.messages.slice(0, 2)), "HOME_READS_THE_HISTORY").toEqual(spoken(HISTORY));
  expect(JSON.stringify(body), "HOME_READS_THE_EXCHANGE").toContain("suitors");
  expect(f.googleAsked, "HOME_READ_ASKS_GOOGLE_ANSWERS").toContain(SESSION);
});

test("another account's chats are not listed, and a listed chat names another account's source as an unknown one", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const loom = await finishedChat(f, penelope, "Weave the shroud");
  expect(loom, "LOOM_ID").toBe("loom-of-penelope");
  const ids = async (device: typeof ship) =>
    ((await (await device.get("/sessions")).json()) as { sessions: { id: string }[] }).sessions.map(
      (session) => session.id,
    );
  expect(await ids(home), "HOME_LISTS_ONLY_THE_VOYAGE").toEqual([SESSION]);
  expect(await ids(ship), "SHIP_LISTS_ONLY_THE_VOYAGE").toEqual([SESSION]);
  expect(await ids(penelope), "PENELOPE_LISTS_ONLY_HER_LOOM").toEqual([loom]);
  expect(await ids(mentor), "MENTOR_LISTS_NOTHING").toEqual([]);

  // A destination Penelope made from Odysseus's chat before #5931 refused another account's source. Its source is
  // named exactly as one this host does not know: no title and no backend.
  const source = async (from: string) => {
    f.db.run("UPDATE sessions SET handoff_from=?, handoff_from_turns=1 WHERE id=?", [from, loom]);
    return (await said(await penelope.get("/sessions"), from, UNKNOWN)).body;
  };
  const unknown = await source(UNKNOWN);
  expect(JSON.parse(unknown).sessions[0].handoffFrom, "UNKNOWN_SOURCE_HAS_NO_TITLE").toEqual({
    sessionId: UNKNOWN,
    title: null,
    afterTurns: 1,
  });
  expect(await source(SESSION), "FOREIGN_SOURCE_NAMED_AS_UNKNOWN").toBe(unknown);
  const listed = await (await penelope.get("/sessions")).text();
  for (const title of ["The ithaca voyage", "Set sail for Ithaca"])
    expect(listed, "FOREIGN_SOURCE_TITLE_NOT_LISTED").not.toContain(title);
  // The owner's account names its own source as before.
  f.db.run("UPDATE sessions SET handoff_from=? WHERE id=?", [SESSION, loom]);
  f.db.run(
    "UPDATE chat_session_owners SET principal_id=?, principal_account=? WHERE session_id=?",
    [f.home.id, principalAccount(f.db, f.home.id), loom],
  );
  const own = (await (await home.get("/sessions")).json()) as {
    sessions: { id: string; handoffFrom?: unknown }[];
  };
  expect(
    own.sessions.find((session) => session.id === loom)?.handoffFrom,
    "OWN_SOURCE_NAMED",
  ).toEqual({ sessionId: SESSION, title: "The ithaca voyage", backendId: "fake", afterTurns: 1 });
});

test("another account's GET /api/sessions/:id/recovery is the unknown session's 404, and its pending card is not read out", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await startChat(f, ship, "Set sail for Ithaca");
  void f.bridges[0]!.requestPermission({
    toolUseId: "sail",
    toolName: "Bash",
    input: { command: "hoist the sail" },
    kind: "tool",
  });
  await until(() => ship.of("tool_approval_request").length === 1, "the card");
  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const) {
    const foreign = await said(await outsider.get(`/sessions/${SESSION}/recovery`));
    const unknown = await said(await outsider.get(`/sessions/${UNKNOWN}/recovery`));
    expect(unknown, `${label}_UNKNOWN_RECOVERY_IS_404`).toEqual({
      status: 404,
      headers: { "cache-control": "no-store", "content-type": "application/json" },
      body: JSON.stringify({
        error: "SESSION_NOT_FOUND",
        message: "This host has no such session.",
      }),
    });
    expect(foreign, `${label}_RECOVERY_ANSWERED_AS_UNKNOWN`).toEqual(unknown);
  }
  const own = await home.get(`/sessions/${SESSION}/recovery`);
  expect(own.status, "HOME_RECOVERY_STATUS").toBe(200);
  const recovery = await own.json();
  expect(recovery.sessionId, "HOME_READS_THE_RECOVERY").toBe(SESSION);
  expect(JSON.stringify(recovery), "HOME_RECOVERY_CARRIES_THE_CARD").toContain("sail");
});

/**
 * The ownership check runs before any recovery state is read: a read of another account's chat would read its accepted
 * work, rollup and pending interactions, and one that fails would answer 500 instead of the unknown 404 (#5939).
 */
test("another account's recovery is the unknown 404 before any of its recovery state is read", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    home = await f.device(f.home);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const outsiders = new Set([f.penelope.id, f.mentor.id]);
  /** Every recovery read, as [chat, caller]. An outsider's read of the voyage fails, as unreadable storage would. */
  const reads: [string, string][] = [];
  const read = recoveryModule.readSessionRecovery;
  const spy = spyOn(recoveryModule, "readSessionRecovery").mockImplementation(
    async (host, sessionId, principal) => {
      reads.push([sessionId, principal.id]);
      if (sessionId === SESSION && outsiders.has(principal.id))
        throw new Error("the voyage's accepted work is unreadable");
      return read(host, sessionId, principal);
    },
  );
  cleanups.push(() => spy.mockRestore());
  const penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const) {
    const unknown = await said(await outsider.get(`/sessions/${UNKNOWN}/recovery`));
    expect(unknown.status, `${label}_UNKNOWN_RECOVERY_STATUS`).toBe(404);
    expect(
      await said(await outsider.get(`/sessions/${SESSION}/recovery`)),
      `${label}_UNREAD_RECOVERY_ANSWERED_AS_UNKNOWN`,
    ).toEqual(unknown);
  }
  expect(
    reads.filter(([id, caller]) => id === SESSION && outsiders.has(caller)),
    "FOREIGN_RECOVERY_NOT_READ",
  ).toEqual([]);
  // A revoked caller is still told 401 first, on another account's chat as on any other.
  const valid = spyOn(f.host, "isPrincipalValid").mockImplementation(
    (principal) => principal.id !== f.penelope.id,
  );
  cleanups.push(() => valid.mockRestore());
  const revoked = await said(await penelope.get(`/sessions/${SESSION}/recovery`));
  expect(revoked, "REVOKED_CALLER_TOLD_401_FIRST").toEqual({
    status: 401,
    headers: { "cache-control": "no-store", "content-type": "application/json" },
    body: JSON.stringify({ error: "Authentication required", authRequired: true }),
  });
  valid.mockRestore();
  const own = await home.get(`/sessions/${SESSION}/recovery`);
  expect(own.status, "HOME_STILL_RECOVERS").toBe(200);
  expect((await own.json()).sessionId, "HOME_RECOVERY_IS_THE_VOYAGE").toBe(SESSION);
  expect(reads, "HOME_RECOVERY_READ").toContainEqual([SESSION, f.home.id]);
});

/**
 * A chat the backend alone holds (imported history) is read only after a probe of its backend. Ownership is asked
 * again once the read is done: a chat another account took meanwhile is answered as unknown.
 */
test("a chat another account takes while its recovery is read is answered as an unknown one", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship),
    penelope = await f.device(f.penelope);
  const BAG = "aeolus-bag";
  f.held.add(BAG);
  const [backend] = await f.host.registry.getBackends();
  const replay = backend!.getHistory.bind(backend);
  const probe = spyOn(backend!, "getHistory").mockImplementation(async (sessionId: string) => {
    // While Penelope's read probes it, the ship's typed request stores the chat with its creator binding (#3337).
    if (sessionId === BAG && !f.db.query("SELECT 1 FROM sessions WHERE id=?").get(BAG)) {
      f.db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'The bag of winds',0,0,'fake')",
        [BAG],
      );
      f.db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [BAG, f.ship.id, principalAccount(f.db, f.ship.id)],
      );
    }
    return replay(sessionId);
  });
  cleanups.push(() => probe.mockRestore());
  expect(
    await said(await penelope.get(`/sessions/${BAG}/recovery`)),
    "PENELOPE_TAKEN_RECOVERY_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await penelope.get(`/sessions/${UNKNOWN}/recovery`)));
  expect(probe, "TAKEN_CHAT_WAS_PROBED").toHaveBeenCalledWith(BAG);
  expect((await ship.get(`/sessions/${BAG}/recovery`)).status, "SHIP_RECOVERS_THE_TAKEN_CHAT").toBe(
    200,
  );
});

for (const mode of ["none", "tailscale", "passkey"] as const)
  test(`a single-account host in auth mode ${mode} reads, lists and recovers its own chat from a second connection`, async () => {
    const f = await ownershipFixture(cleanups);
    const [first, second] = singleAccountPair(f, mode);
    const a = await f.device(first),
      b = await f.device(second);
    await finishedChat(f, a, "Set sail for Ithaca");
    const read = (await (await b.get(`/sessions/${SESSION}`)).json()) as {
      messages: { role: string; content: string }[];
    };
    expect(spoken(read.messages), `${mode.toUpperCase()}_READS`).toEqual(spoken(HISTORY));
    const list = (await (await b.get("/sessions")).json()) as { sessions: { id: string }[] };
    expect(
      list.sessions.map((session) => session.id),
      `${mode.toUpperCase()}_LISTS`,
    ).toEqual([SESSION]);
    const recovery = await b.get(`/sessions/${SESSION}/recovery`);
    expect(recovery.status, `${mode.toUpperCase()}_RECOVERS`).toBe(200);
  });

/**
 * A chat with no ownership record is the owner's account's in the host's auth mode (#5940, ruling A): under proxy
 * auth an owner login reads, lists and recovers it, and a proxy user is answered as for an unknown chat.
 */
test("a chat with no ownership record is read, listed and recovered for the owner's account only", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy" });
  const penelope = await f.device(f.penelope),
    home = await f.device(f.home);
  f.db.run(
    "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES ('aeolus-bag','The bag of winds',0,0,'fake')",
  );
  f.held.add("aeolus-bag");
  const read = (await (await home.get("/sessions/aeolus-bag")).json()) as { messages: unknown };
  expect(read.messages, "UNOWNED_CHAT_READ").toEqual(HISTORY);
  const list = (await (await home.get("/sessions")).json()) as { sessions: { id: string }[] };
  expect(
    list.sessions.map((session) => session.id),
    "UNOWNED_CHAT_LISTED",
  ).toEqual(["aeolus-bag"]);
  expect((await home.get("/sessions/aeolus-bag/recovery")).status, "UNOWNED_CHAT_RECOVERED").toBe(
    200,
  );
  expect(
    await said(await penelope.get("/sessions/aeolus-bag"), "aeolus-bag", UNKNOWN),
    "UNOWNED_CHAT_READ_AS_UNKNOWN_BY_PROXY_USER",
  ).toEqual(await said(await penelope.get(`/sessions/${UNKNOWN}`)));
  const foreignList = (await (await penelope.get("/sessions")).json()) as {
    sessions: { id: string }[];
  };
  expect(foreignList.sessions, "UNOWNED_CHAT_NOT_LISTED_FOR_PROXY_USER").toEqual([]);
  expect(
    await said(await penelope.get("/sessions/aeolus-bag/recovery"), "aeolus-bag", UNKNOWN),
    "UNOWNED_CHAT_RECOVERY_AS_UNKNOWN_FOR_PROXY_USER",
  ).toEqual(await said(await penelope.get(`/sessions/${UNKNOWN}/recovery`)));
});

test("a chat whose ownership cannot be read is read as unknown and left out of the list, and the rest is listed", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  await finishedChat(f, ship, "Weave the shroud");
  const owned = f.host.catalog.sessionOwnedBy!;
  const read = spyOn(f.host.catalog, "sessionOwnedBy").mockImplementation(
    (sessionId, principalId) => {
      if (sessionId === SESSION) throw new Error("the ownership rows are unreadable");
      return owned(sessionId, principalId);
    },
  );
  cleanups.push(() => read.mockRestore());
  const foreign = await said(await ship.get(`/sessions/${SESSION}`), SESSION, UNKNOWN);
  expect(foreign, "UNREADABLE_OWNERSHIP_READ_AS_UNKNOWN").toEqual(
    await said(await ship.get(`/sessions/${UNKNOWN}`)),
  );
  const list = (await (await ship.get("/sessions")).json()) as { sessions: { id: string }[] };
  expect(
    list.sessions.map((session) => session.id),
    "UNREADABLE_OWNERSHIP_LEFT_OUT",
  ).toEqual(["loom-of-penelope"]);
  expect((await ship.get(`/sessions/${SESSION}/recovery`)).status, "UNREADABLE_RECOVERY_404").toBe(
    404,
  );
});

/**
 * Through `createApp` itself, in password mode: the composition root hands `mayActOnSession` to the session routes,
 * so Mentor's agent login is answered as for an unknown chat while Odysseus's second login reads it.
 */
test("createApp answers another account's session reads as unknown ones and the owner's second login as before", async () => {
  const SECRET = "session-routes-ownership-secret-0123456789";
  const backend: AgentBackend = {
    id: "fixture",
    bridgeToolPrefix: "",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: true,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    async listProfiles() {
      return [{ id: "default", label: "Default" }];
    },
    async startTurn() {},
    async listSessions() {
      return [
        {
          id: SESSION,
          title: "The ithaca voyage",
          createdAt: 1,
          lastActiveAt: 2,
          totalCostUsd: 0,
          numTurns: 1,
        },
      ];
    },
    async getHistory(sessionId: string) {
      return sessionId === SESSION ? HISTORY : [];
    },
  };
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  cleanups.push(() => t.close());
  const [ship, home] = [1, 2].map((n) =>
    seedServingDb(t.app.db, (db) =>
      createPrincipal(db, { authMethod: "password", label: `Odysseus ${n}`, ttlSeconds: 3600 }),
    ),
  );
  const mentor = seedServingDb(t.app.db, (db) =>
    createPrincipal(db, {
      authMethod: "delegated",
      createdBy: ship!.id,
      label: "Mentor",
      ttlSeconds: 3600,
    }),
  );
  // The chat as a typed request from the ship stores it: its row and its creator binding (#3337).
  seedServingDb(t.app.db, (db) => {
    db.run(
      "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'Set sail for Ithaca',1,2,'fixture')",
      [SESSION],
    );
    db.run(
      "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
      [SESSION, ship!.id, principalAccount(db, ship!.id)],
    );
  });
  const as = async (id: string) => ({
    headers: {
      cookie: (await generateSignedCookie("brain_ui_session", id, SECRET)).split(";")[0]!,
    },
  });
  const get = async (principalId: string, path: string) =>
    t.fetch(`/api${path}`, await as(principalId));

  expect(
    await said(await get(mentor.id, `/sessions/${SESSION}`), SESSION, UNKNOWN),
    "APP_SESSION_READ_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await get(mentor.id, `/sessions/${UNKNOWN}`)));
  expect(
    await said(await get(mentor.id, `/sessions/${SESSION}/recovery`)),
    "APP_RECOVERY_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await get(mentor.id, `/sessions/${UNKNOWN}/recovery`)));
  const mentorList = await (await get(mentor.id, "/sessions")).json();
  expect(mentorList.sessions, "APP_LIST_OMITS_FOREIGN_CHAT").toEqual([]);

  const own = await (await get(home!.id, `/sessions/${SESSION}`)).json();
  expect(own.messages, "APP_HOME_READS_THE_HISTORY").toEqual(HISTORY);
  expect((await get(home!.id, `/sessions/${SESSION}/recovery`)).status, "APP_HOME_RECOVERS").toBe(
    200,
  );
  const homeList = await (await get(home!.id, "/sessions")).json();
  expect(
    homeList.sessions.map((session: { id: string }) => session.id),
    "APP_HOME_LISTS_THE_CHAT",
  ).toEqual([SESSION]);
});

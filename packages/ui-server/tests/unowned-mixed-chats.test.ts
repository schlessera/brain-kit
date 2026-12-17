/**
 * Chats with no ownership record, and chats with mixed evidence (#5940, rulings A and M1;
 * docs/decisions/unowned-and-mixed-chats.md).
 *
 * - **A.** A chat no ownership record names (one from before typed chats were bound to their creator, #3337, or one
 *   only a backend holds) is the owner's account's in the host's auth mode: an owner login in every mode, the
 *   operator under `none` and `tailscale`. A proxy user and a delegated agent are told it is unknown.
 * - **M1.** A creator binding decides: another account's voice records from before #5939 stop counting, and stay
 *   stored. A mixed chat with no creator binding still refuses everyone.
 *
 * The cast is #4594's and #5931's (`helpers/session-ownership-fixture.ts`): Odysseus on the ship and at Ithaca (one
 * account, two logins), Penelope as a proxy user and Mentor as a delegated agent (each its own account). Every refusal
 * is compared, frame for frame or field for field, with what a never-seen id is told on the same surface. The last
 * tests go through `createApp`, so the wiring that gives the catalog the host's mode is proven too.
 */
import { createTestUiDb as createUiDb } from "./helpers/seed-ui-db.js";
import { afterEach, expect, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { createStaticBackendRegistry } from "../src/agent/backend";

import { createPrincipal, resolveAmbientPrincipal, type Principal } from "../src/db/principals";
import { principalAccount } from "../src/middleware/account-partition";
import type { AuthMode } from "../src/middleware/auth";
import { chatOwnedBy, type OwnershipRecord } from "../src/ws/chat-lifecycle";
import { httpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  finishedChat,
  HISTORY,
  ownershipFixture,
  renamed,
  SESSION,
  singleAccountPair,
  UNKNOWN,
  type Frame,
  type OwnershipDevice,
  type OwnershipFixture,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A chat the host recorded before #3337 bound typed chats to their creator: its row, and no ownership record. */
const BAG = "aeolus-bag";

/** A resume's answer has ended: its refusal, or the replay's closing status. */
const resumeSettled = (sessionId: string) => (frames: Frame[]) =>
  frames.some((x) => (x.type === "error" || x.type === "status") && x.sessionId === sessionId);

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

/** A chat row the backend holds a transcript for, with no ownership record at all. */
function unownedChat(f: OwnershipFixture, id = BAG) {
  f.db.run(
    "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'The bag of winds',0,0,'fake')",
    [id],
  );
  f.held.add(id);
}

/** What `device` is told, over the WebSocket and the session read, of `sessionId` and of a never-seen id. */
async function answers(device: OwnershipDevice, sessionId: string, label: string) {
  const resume = await device.answer(
    { type: "session_resume", sessionId },
    resumeSettled(sessionId),
    `${label}'s resume`,
  );
  const unknownResume = await device.answer(
    { type: "session_resume", sessionId: UNKNOWN },
    resumeSettled(UNKNOWN),
    `${label}'s unknown resume`,
  );
  return {
    resume,
    unknownResume,
    read: await said(await device.get(`/sessions/${sessionId}`), sessionId, UNKNOWN),
    unknownRead: await said(await device.get(`/sessions/${UNKNOWN}`)),
  };
}

/** `device` is told of `sessionId` exactly what it is told of an id nobody knows, on both surfaces. */
async function refusedAsUnknown(device: OwnershipDevice, sessionId: string, label: string) {
  const seen = await answers(device, sessionId, label);
  expect(renamed(seen.resume, sessionId, UNKNOWN), `${label}_RESUME_ANSWERED_AS_UNKNOWN`).toEqual(
    renamed(seen.unknownResume, UNKNOWN, UNKNOWN),
  );
  expect(seen.read, `${label}_READ_ANSWERED_AS_UNKNOWN`).toEqual(seen.unknownRead);
}

/** `device` is replayed `sessionId` over the WebSocket and reads its history over HTTP. */
async function reaches(device: OwnershipDevice, sessionId: string, label: string) {
  const resume = await device.answer(
    { type: "session_resume", sessionId },
    resumeSettled(sessionId),
    `${label}'s resume`,
  );
  expect(
    resume.some((x) => x.type === "session_info" && x.sessionId === sessionId),
    `${label}_RESUME_REPLAYS_THE_CHAT`,
  ).toBe(true);
  const read = (await (await device.get(`/sessions/${sessionId}`)).json()) as {
    messages: { role: string; content: string }[];
  };
  expect(
    read.messages.map(({ role, content }) => ({ role, content })),
    `${label}_READS_THE_HISTORY`,
  ).toEqual(HISTORY.map(({ role, content }) => ({ role, content })));
}

/** The owner's principal in each mode the ruling names: the operator under `none` and `tailscale`, a login otherwise. */
const OWNER_MODES: [label: string, mode: AuthMode, owner: (f: OwnershipFixture) => Principal][] = [
  ["NONE", "none", (f) => singleAccountPair(f, "none")[0]],
  ["TAILSCALE", "tailscale", (f) => singleAccountPair(f, "tailscale")[0]],
  ["PASSKEY", "password", (f) => singleAccountPair(f, "passkey")[0]],
  ["PASSWORD", "password", (f) => f.ship],
];

for (const [label, mode, ownerOf] of OWNER_MODES)
  test(`under ${label.toLowerCase()} a chat with no ownership record reaches the owner's account, and a delegated agent is told it is unknown`, async () => {
    const f = await ownershipFixture(cleanups, { authMode: mode });
    unownedChat(f);
    await reaches(await f.device(ownerOf(f)), BAG, `${label}_OWNER`);
    await refusedAsUnknown(await f.device(f.mentor), BAG, `${label}_AGENT`);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM chat_session_owners").get(),
      `${label}_NO_OWNERSHIP_WRITTEN`,
    ).toEqual({ n: 0 });
  });

test("under proxy auth a proxy user and a delegated agent are told a chat with no ownership record is unknown and do not list it, and an owner login reaches it", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy" });
  unownedChat(f);
  const penelope = await f.device(f.penelope);
  await refusedAsUnknown(penelope, BAG, "PROXY_USER");
  await refusedAsUnknown(await f.device(f.mentor), BAG, "PROXY_AGENT");
  const listed = (await (await penelope.get("/sessions")).json()) as { sessions: { id: string }[] };
  expect(
    listed.sessions.map((session) => session.id),
    "PROXY_USER_DOES_NOT_LIST_THE_CHAT",
  ).toEqual([]);
  await reaches(await f.device(f.home), BAG, "PROXY_OWNER_LOGIN");
});

/**
 * A voice start of `principal` on `sessionId`, as one before #5939 recorded it: the chat's dialogue owner (a chat has
 * one, so only the first start writes it) and an epoch.
 */
function voiceStart(
  f: OwnershipFixture,
  principal: Principal,
  sessionId: string,
  id: string,
  first = true,
) {
  if (first)
    f.db.run(
      "INSERT INTO dialogue_owners(id,principal_id,principal_account,session_id,coverage,created_at) VALUES (?,?,?,?,'complete',1)",
      [`${id}-owner`, principal.id, principalAccount(f.db, principal.id), sessionId],
    );
  f.db.run(
    "INSERT INTO conversation_epochs(id,principal_id,principal_account,epoch,session_id,updated_at) VALUES (?,?,?,1,?,1)",
    [`${id}-epoch`, principal.id, principalAccount(f.db, principal.id), sessionId],
  );
}

const voiceRecords = (f: OwnershipFixture) =>
  f.db
    .query(
      "SELECT 'owner' AS kind, id, principal_id AS principalId FROM dialogue_owners UNION ALL SELECT 'epoch', id, principal_id FROM conversation_epochs ORDER BY 1, 2",
    )
    .all();

test("a chat with its creator binding and another account's pre-#5939 voice records reaches its creator's account on the WebSocket and the session read, and is unknown to the other account", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy" });
  await finishedChat(f, await f.device(f.ship), "Set sail for Ithaca");
  voiceStart(f, f.penelope, SESSION, "suitors");
  const stored = voiceRecords(f);
  expect(stored, "MIXED_VOICE_RECORDS_SEEDED").toHaveLength(2);

  await reaches(await f.device(f.home), SESSION, "MIXED_CREATOR_SECOND_LOGIN");
  await reaches(await f.device(f.ship), SESSION, "MIXED_CREATOR");
  await refusedAsUnknown(await f.device(f.penelope), SESSION, "MIXED_OTHER_ACCOUNT");
  await refusedAsUnknown(await f.device(f.mentor), SESSION, "MIXED_AGENT");
  // The other account's records stop counting; none of them is removed or rewritten.
  expect(voiceRecords(f), "MIXED_VOICE_RECORDS_KEPT").toEqual(stored);
});

test("a chat with two accounts' voice records and no creator binding stays unknown to every caller", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy" });
  unownedChat(f, "hall-of-aeolus");
  voiceStart(f, f.ship, "hall-of-aeolus", "aeolus");
  voiceStart(f, f.penelope, "hall-of-aeolus", "loom", false);
  for (const [label, principal] of [
    ["SHIP", f.ship],
    ["HOME", f.home],
    ["PENELOPE", f.penelope],
  ] as const)
    await refusedAsUnknown(await f.device(principal), "hall-of-aeolus", `UNBOUND_MIXED_${label}`);
});

test("the account rule over ownership records, unit by unit: rule A by mode and M1 by evidence", () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const ship = createPrincipal(db, { authMethod: "password", label: "Ship", ttlSeconds: 3600 });
  const tablet = createPrincipal(db, { authMethod: "passkey", label: "Tablet", ttlSeconds: 3600 });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: ship.id,
    ttlSeconds: 3600,
  });
  const operator = resolveAmbientPrincipal(db, "none", "No authentication", "No authentication");
  const device = resolveAmbientPrincipal(db, "tailscale", "100.64.0.7", "100.64.0.7");
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");

  // Rule A: no record at all.
  const none = { owners: [] };
  const table: [string, Principal, AuthMode | undefined, boolean][] = [
    ["PASSWORD_LOGIN_IN_PASSWORD", ship, "password", true],
    ["PASSKEY_LOGIN_IN_PASSWORD", tablet, "password", true],
    ["OWNER_LOGIN_IN_PROXY", ship, "proxy", true],
    ["OPERATOR_IN_NONE", operator, "none", true],
    ["DEVICE_IN_TAILSCALE", device, "tailscale", true],
    ["PROXY_USER_IN_PROXY", penelope, "proxy", false],
    ["AGENT_IN_PASSWORD", mentor, "password", false],
    ["AGENT_IN_NONE", mentor, "none", false],
    ["NO_MODE_OWNER_LOGIN", ship, undefined, true],
    ["NO_MODE_OPERATOR", operator, undefined, false],
  ];
  for (const [label, principal, mode, expected] of table)
    expect(chatOwnedBy(db, none, principal.id, mode), `RULE_A_${label}`).toBe(expected);
  expect(chatOwnedBy(db, none, "never-signed-in", "none"), "RULE_A_UNKNOWN_PRINCIPAL").toBe(false);

  // M1: a creator binding outweighs another account's voice records, never an unknown one.
  const record = (principal: Principal, source?: OwnershipRecord["source"], account?: string) => ({
    principalId: principal.id,
    account: account ?? principalAccount(db, principal.id),
    ...(source ? { source } : {}),
  });
  const mixed = { owners: [record(ship, "creator"), record(penelope, "voice")] };
  expect(chatOwnedBy(db, mixed, tablet.id, "proxy"), "M1_CREATOR_ACCOUNT_ADMITTED").toBe(true);
  expect(chatOwnedBy(db, mixed, penelope.id, "proxy"), "M1_VOICE_ACCOUNT_REFUSED").toBe(false);
  const corrupt = { owners: [record(ship, "creator"), record(penelope, "voice", "corrupt")] };
  expect(chatOwnedBy(db, corrupt, ship.id, "proxy"), "M1_UNREADABLE_VOICE_RECORD_REFUSES").toBe(
    false,
  );
  const gone = {
    owners: [
      record(ship, "creator"),
      { principalId: "polyphemus", account: null, source: "voice" as const },
    ],
  };
  expect(chatOwnedBy(db, gone, ship.id, "proxy"), "M1_GONE_PRINCIPAL_VOICE_RECORD_REFUSES").toBe(
    false,
  );
  const typed = { owners: [record(ship, "creator"), record(penelope)] };
  expect(chatOwnedBy(db, typed, ship.id, "proxy"), "M1_ONLY_VOICE_RECORDS_STOP_COUNTING").toBe(
    false,
  );
  const unbound = { owners: [record(ship, "voice"), record(penelope, "voice")] };
  expect(chatOwnedBy(db, unbound, ship.id, "proxy"), "M1_NO_CREATOR_STILL_REFUSES").toBe(false);
});

/** A backend that holds the voyage and the bag, for a real `createApp`. */
const backend: AgentBackend = {
  id: "fixture",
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
    return [];
  },
  async getHistory(sessionId: string) {
    return sessionId === BAG || sessionId === SESSION ? HISTORY : [];
  },
};

/** The GitHub detail route of `sessionId`: its own `owns` callback in `createApp`, beside the session read's. */
const github = (sessionId: string) => `/sessions/${sessionId}/github/odysseus/ithaca/12/comments`;

/** A real `createApp` in `env`'s mode, with the bag (no ownership record) and the voyage seeded by `seed`. */
async function app(env: Record<string, string>, seed: (db: import("bun:sqlite").Database) => void) {
  const t = await httpContractApp({
    env: { COOKIE_SECRET: SECRET, BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1", ...env },
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  cleanups.push(() => t.close());
  seedServingDb(t.app.db, (db) => {
    for (const id of [BAG, SESSION])
      db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'The voyage',1,2,'fixture')",
        [id],
      );
    seed(db);
  });
  return t;
}

/** The voyage as a typed request of `creator` stores it, and a voice start of `voice` joined it before #5939. */
function mixedVoyage(db: import("bun:sqlite").Database, creator: string, voice: string) {
  db.run(
    "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
    [SESSION, creator, principalAccount(db, creator)],
  );
  db.run(
    "INSERT INTO conversation_epochs(id,principal_id,principal_account,epoch,session_id,updated_at) VALUES ('suitors-epoch',?,?,1,?,1)",
    [voice, principalAccount(db, voice), SESSION],
  );
}

const SECRET = "unowned-mixed-chats-secret-0123456789";

/** `get` reads both chats' history over the session route, and passes the GitHub route's account rule. */
async function appReaches(
  get: (path: string) => Response | Promise<Response>,
  chats: string[],
  label: string,
) {
  for (const chat of chats) {
    const read = await get(`/sessions/${chat}`);
    expect(read.status, `${label}_${chat}_READ_STATUS`).toBe(200);
    expect(
      ((await read.json()) as { messages: unknown[] }).messages,
      `${label}_${chat}_READS_THE_HISTORY`,
    ).toHaveLength(HISTORY.length);
    // Past the account rule, the route looks for the object in the chat's history and finds none.
    expect(
      ((await (await get(github(chat))).json()) as { error: { reason: string } }).error.reason,
      `${label}_${chat}_PASSES_GITHUB_OWNERSHIP`,
    ).toBe("not_in_session");
  }
}

/** `get` is told of each chat exactly what it is told of an unknown id, on the session read and the GitHub route. */
async function appRefuses(
  get: (path: string) => Response | Promise<Response>,
  chats: string[],
  label: string,
) {
  for (const chat of chats) {
    expect(
      await said(await get(`/sessions/${chat}`), chat, UNKNOWN),
      `${label}_${chat}_READ_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await get(`/sessions/${UNKNOWN}`)));
    expect(
      await said(await get(github(chat)), chat, UNKNOWN),
      `${label}_${chat}_GITHUB_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await get(github(UNKNOWN))));
  }
}

/**
 * Through `createApp`, which gives the catalog the host's mode: under `none` every request is the operator, which
 * reads a chat with no ownership record and the mixed chat it created.
 */
test("createApp under none gives the operator a chat with no ownership record and the mixed chat it created", async () => {
  const t = await app({ AUTH_MODE: "none" }, (db) => {
    const operator = resolveAmbientPrincipal(db, "none", "No authentication", "No authentication");
    const ship = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    });
    const mentor = createPrincipal(db, {
      authMethod: "delegated",
      createdBy: ship.id,
      label: "Mentor",
      ttlSeconds: 3600,
    });
    mixedVoyage(db, operator.id, mentor.id);
  });
  await appReaches((path) => t.fetch(`/api${path}`), [BAG, SESSION], "APP_NONE_OPERATOR");
});

test("createApp under password gives an owner login both chats and tells a delegated agent each is unknown", async () => {
  let ship!: Principal, mentor!: Principal;
  const t = await app(
    { AUTH_MODE: "password", BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash" },
    (db) => {
      ship = createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 3600 });
      mentor = createPrincipal(db, {
        authMethod: "delegated",
        createdBy: ship.id,
        label: "Mentor",
        ttlSeconds: 3600,
      });
      mixedVoyage(db, ship.id, mentor.id);
    },
  );
  const as = (principal: Principal) => async (path: string) =>
    t.fetch(`/api${path}`, {
      headers: {
        cookie: (await generateSignedCookie("brain_ui_session", principal.id, SECRET)).split(
          ";",
        )[0]!,
      },
    });
  await appReaches(as(ship), [BAG, SESSION], "APP_PASSWORD_OWNER");
  await appRefuses(as(mentor), [BAG, SESSION], "APP_PASSWORD_AGENT");
});

test("createApp under proxy tells a proxy user a chat with no ownership record is unknown, and gives a mixed chat to its creator only", async () => {
  const user = (name: string) => (path: string) =>
    t.fetch(`/api${path}`, { headers: { "x-forwarded-user": name } });
  const t = await app(
    { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" },
    (db) => {
      const odysseus = resolveAmbientPrincipal(db, "proxy", "odysseus", "odysseus");
      const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "penelope");
      mixedVoyage(db, odysseus.id, penelope.id);
    },
  );
  await appReaches(user("odysseus"), [SESSION], "APP_PROXY_CREATOR");
  await appRefuses(user("odysseus"), [BAG], "APP_PROXY_CREATOR");
  await appRefuses(user("penelope"), [BAG, SESSION], "APP_PROXY_OTHER_USER");
});

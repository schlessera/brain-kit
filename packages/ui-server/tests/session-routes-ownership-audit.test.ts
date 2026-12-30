/**
 * Every other HTTP route that names a session answers only the chat's account (#5939, audit round), by the rule every
 * WebSocket message acting on a session asks (`mayActOnSession`, #5931): the attachment reads, the worker profile, the
 * network grants, the turn journal and its code history, and the user history operations. Another account's chat is
 * answered exactly as an unknown id on that route (status, headers and body), and nothing of it is read or changed.
 *
 * The cast is #4594's and #5931's (`helpers/session-ownership-fixture.ts`): Odysseus on the ship and at Ithaca (one
 * account, two logins), Penelope as a proxy user and Mentor as a delegated agent (each its own account). The routes are
 * mounted over the fixture's host and database as `createApp` mounts them; the last test goes through `createApp`
 * itself, so the wiring that hands the rule to the routes is proven too.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { createKeyedLock, type AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { AppEnv } from "../src/app-env";
import { createStaticBackendRegistry } from "../src/agent/backend";
import type { CodeChangeHistory } from "../src/brain/code-change-history";
import type { GovernedTurns } from "../src/brain/governed-turn";
import { createTurnJournal } from "../src/brain/turn-journal";
import { createTurnReverts } from "../src/brain/turn-revert";
import { createWriterGate } from "../src/brain/writer-gate";
import { createUiDb } from "../src/db/client";
import {
  createPrincipal,
  isUsablePrincipal,
  resolvePrincipal,
  type Principal,
} from "../src/db/principals";
import { createGoogleReadGrants, type GoogleReadGrantContext } from "../src/google/read-grants";
import type { GovernanceWrites } from "../src/governance/event-writes";
import * as networkGrantsModule from "../src/governance/network-grants";
import { principalAccount } from "../src/middleware/account-partition";
import { createAttachmentReadRoutes } from "../src/routes/attachment-reads";
import { createGoogleReadGrantRoutes } from "../src/routes/google-read-grants";
import { createJournalRoutes } from "../src/routes/journal";
import { createNetworkGrantRoutes } from "../src/routes/network-grants";
import { createSessionProfileRoutes } from "../src/routes/session-profiles";
import { createTurnRevertRoutes } from "../src/routes/turn-revert";
import { chatOwnedBy, resolveChat } from "../src/ws/chat-lifecycle";
import type { WsHost } from "../src/ws/host";
import { createSessionProfiles } from "../src/ws/session-profiles";
import { mayActOnSession } from "../src/ws/session-recovery";
import { httpContractApp } from "./helpers/http-contract-app";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  finishedChat,
  HISTORY,
  ownershipFixture,
  SESSION,
  UNKNOWN,
  type OwnershipFixture,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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

/** `routes` under `/api` over the fixture's database; each caller names itself by header, as the fixture's own mount. */
function mount(f: OwnershipFixture, ...routes: Hono<AppEnv>[]) {
  const http = new Hono<AppEnv>();
  http.use("*", async (c, next) => {
    const id = c.req.header("x-odysseus-principal");
    const principal = id ? resolvePrincipal(f.db, id) : null;
    if (principal) c.set("principal", principal);
    await next();
  });
  for (const route of routes) http.route("/api", route);
  return (principal: Principal) => {
    const send = (method: string, path: string, body?: unknown) =>
      http.request(`/api${path}`, {
        method,
        headers: {
          "x-odysseus-principal": principal.id,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    return {
      get: (path: string) => send("GET", path),
      put: (path: string, body: unknown) => send("PUT", path, body),
      post: (path: string, body: unknown) => send("POST", path, body),
      delete: (path: string) => send("DELETE", path),
    };
  };
}

/** The rule `createApp` hands every route naming a session. */
const ownsOn = (f: OwnershipFixture) => (sessionId: string, principalId: string) =>
  mayActOnSession(f.host, sessionId, principalId);

/** The two outsiders: a proxy user and a delegated agent, each its own account. */
const outsiders = (f: OwnershipFixture) =>
  [
    ["PENELOPE", f.penelope],
    ["MENTOR", f.mentor],
  ] as const;

test("another account's GET /api/sessions/:id/attachment-reads reads as an unknown session's, and none of its reads is read", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const asked: string[] = [];
  const drafts = {
    settled: async () => {},
    attachmentReads(sessionId: string) {
      asked.push(sessionId);
      return sessionId === SESSION
        ? [
            {
              fileId: "harbour-permit-of-ithaca",
              sessionId,
              turnId: "voyage-turn",
              outcome: "read" as const,
              scope: null,
              at: 1,
            },
          ]
        : [];
    },
  };
  // The fixture's host, with a draft store whose reads it records.
  const host = Object.create(f.host, { drafts: { value: drafts } }) as WsHost;
  const as = mount(f, createAttachmentReadRoutes(host));

  for (const [label, outsider] of outsiders(f)) {
    const foreign = await said(
      await as(outsider).get(`/sessions/${SESSION}/attachment-reads`),
      SESSION,
      UNKNOWN,
    );
    const unknown = await said(await as(outsider).get(`/sessions/${UNKNOWN}/attachment-reads`));
    expect(unknown, `${label}_UNKNOWN_ATTACHMENT_READS_ARE_EMPTY`).toEqual({
      status: 200,
      headers: { "cache-control": "no-store", "content-type": "application/json" },
      body: JSON.stringify({ sessionId: UNKNOWN, reads: [] }),
    });
    expect(foreign, `${label}_ATTACHMENT_READS_ANSWERED_AS_UNKNOWN`).toEqual(unknown);
  }
  expect(asked, "FOREIGN_ATTACHMENT_READS_NOT_READ").not.toContain(SESSION);

  const own = (await (await as(f.home).get(`/sessions/${SESSION}/attachment-reads`)).json()) as {
    reads: { fileId: string }[];
  };
  expect(
    own.reads.map((read) => read.fileId),
    "HOME_READS_THE_ATTACHMENT_READS",
  ).toEqual(["harbour-permit-of-ithaca"]);
});

test("another account's chat profile reads and saves as an unknown chat's, and nothing of it is read or written", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const turns = {
    facts: () => ({
      policyProfile: "governed" as const,
      policy: { hash: "odysseus-policy", policy: resolveGovernancePolicy({ schema_version: 1 }) },
    }),
  } as unknown as GovernedTurns;
  const profiles = createSessionProfiles(f.db, turns);
  const as = mount(f, createSessionProfileRoutes(profiles, ownsOn(f)));
  const preference = () =>
    (
      f.db
        .query("SELECT preference FROM session_worker_profiles WHERE session_id = ?")
        .get(SESSION) as { preference: string } | null
    )?.preference;
  expect(
    (await as(f.ship).put(`/sessions/${SESSION}/profile`, { preference: "strict" })).status,
    "SHIP_SAVES_STRICT",
  ).toBe(200);

  for (const [label, outsider] of outsiders(f)) {
    const unknownRead = await said(await as(outsider).get(`/sessions/${UNKNOWN}/profile`));
    expect(unknownRead, `${label}_UNKNOWN_PROFILE_READ_IS_404`).toEqual({
      status: 404,
      headers: { "cache-control": "no-store", "content-type": "application/json" },
      body: JSON.stringify({ error: "This chat is not known to the host." }),
    });
    expect(
      await said(await as(outsider).get(`/sessions/${SESSION}/profile`), SESSION, UNKNOWN),
      `${label}_PROFILE_READ_ANSWERED_AS_UNKNOWN`,
    ).toEqual(unknownRead);

    const save = { preference: "governed" };
    const unknownSave = await said(await as(outsider).put(`/sessions/${UNKNOWN}/profile`, save));
    expect(unknownSave, `${label}_UNKNOWN_PROFILE_SAVE_IS_404`).toEqual(unknownRead);
    expect(
      await said(await as(outsider).put(`/sessions/${SESSION}/profile`, save), SESSION, UNKNOWN),
      `${label}_PROFILE_SAVE_ANSWERED_AS_UNKNOWN`,
    ).toEqual(unknownSave);
    expect(preference(), `${label}_PROFILE_SAVE_WRITES_NOTHING`).toBe("strict");

    // The code-change switch already asked the chat's owners (`authorizeCodeChanges`): unchanged, and the same.
    expect(
      await said(await as(outsider).get(`/sessions/${SESSION}/code-changes`), SESSION, UNKNOWN),
      `${label}_CODE_CHANGES_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).get(`/sessions/${UNKNOWN}/code-changes`)));
  }

  // Another login of the owner's account reads and saves the chat's profile.
  const own = (await (await as(f.home).get(`/sessions/${SESSION}/profile`)).json()) as {
    preference: string;
  };
  expect(own.preference, "HOME_READS_THE_PROFILE").toBe("strict");
  expect(
    (await as(f.home).put(`/sessions/${SESSION}/profile`, { preference: "governed" })).status,
    "HOME_SAVES_THE_PROFILE",
  ).toBe(200);
  expect(preference(), "HOME_SAVE_WRITTEN").toBe("governed");
});

test("another account's network grants are listed and revoked as an unknown chat's, and nothing of them is read or recorded", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const loom = await finishedChat(f, ship, "Weave the shroud");
  const dialogueOwner = (id: string, principal: Principal, sessionId: string) =>
    f.db.run(
      "INSERT INTO dialogue_owners(id,principal_id,principal_account,session_id,coverage,created_at) VALUES (?,?,?,?,'complete',0)",
      [id, principal.id, principalAccount(f.db, principal.id), sessionId],
    );
  // The voyage's dialogue owner is the ship, as a voice conversation of the ship's on it would record.
  dialogueOwner("voyage-owner", f.ship, SESSION);
  // On the loom, a voice start of Penelope's before #5939 refused one wrote her dialogue owner beside the ship's chat.
  dialogueOwner("loom-owner", f.penelope, loom);
  const asked: string[] = [];
  const recorded: unknown[] = [];
  const governanceWrites = {
    safety(_turnId: string | null, sessionId: string) {
      asked.push(sessionId);
      return { coverage: { state: "complete" } };
    },
    async record(event: unknown) {
      recorded.push(event);
    },
  } as unknown as GovernanceWrites;
  const as = mount(
    f,
    createNetworkGrantRoutes({
      db: f.db,
      governanceWrites,
      isPrincipalValid: (principal) => f.host.isPrincipalValid(principal),
      owns: ownsOn(f),
    }),
  );

  for (const [label, outsider] of outsiders(f)) {
    const unknownList = await said(await as(outsider).get(`/sessions/${UNKNOWN}/network-grants`));
    expect(unknownList, `${label}_UNKNOWN_GRANTS_ARE_404`).toEqual({
      status: 404,
      headers: { "cache-control": "no-store", "content-type": "application/json" },
      body: JSON.stringify({ error: "Session not found" }),
    });
    expect(
      await said(await as(outsider).get(`/sessions/${SESSION}/network-grants`), SESSION, UNKNOWN),
      `${label}_GRANTS_ANSWERED_AS_UNKNOWN`,
    ).toEqual(unknownList);
    expect(
      await said(
        await as(outsider).delete(`/sessions/${SESSION}/network-grants/ng-voyage`),
        SESSION,
        UNKNOWN,
      ),
      `${label}_GRANT_REVOKE_ANSWERED_AS_UNKNOWN`,
    ).toEqual(
      await said(await as(outsider).delete(`/sessions/${UNKNOWN}/network-grants/ng-voyage`)),
    );
  }
  // The dialogue owner Penelope wrote into the ship's chat does not make it hers.
  expect(
    await said(await as(f.penelope).get(`/sessions/${loom}/network-grants`), loom, UNKNOWN),
    "MIXED_CHAT_GRANTS_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await as(f.penelope).get(`/sessions/${UNKNOWN}/network-grants`)));
  expect(asked, "FOREIGN_GRANTS_NOT_READ").toEqual([]);
  expect(recorded, "FOREIGN_REVOKE_RECORDS_NOTHING").toEqual([]);

  // Another login of the owner's account lists the chat's grants and reaches its revocation.
  const own = await as(f.home).get(`/sessions/${SESSION}/network-grants`);
  expect(own.status, "HOME_LISTS_THE_GRANTS").toBe(200);
  expect(await own.json(), "HOME_GRANT_LIST").toEqual({ sessionId: SESSION, grants: [] });
  expect(
    await (await as(f.home).delete(`/sessions/${SESSION}/network-grants/ng-voyage`)).json(),
    "HOME_REVOKE_REACHES_THE_GRANTS",
  ).toEqual({ error: "Grant not found" });
});

/**
 * The network grants ask the chat's account before they read who owns the chat by #3595's records: a read of them that
 * fails for another account's chat would answer 500 instead of the unknown 404 (#5939).
 */
test("another account's network grants are the unknown 404 before the chat's #3595 owner is read", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  let outsiderAsking = true;
  /** Every chat whose #3595 owner was read. An outsider's read of the voyage's fails, as unreadable storage would. */
  const owners: string[] = [];
  const resolve = networkGrantsModule.resolveSessionOwner;
  const spy = spyOn(networkGrantsModule, "resolveSessionOwner").mockImplementation(
    (db, sessionId) => {
      owners.push(sessionId);
      if (sessionId === SESSION && outsiderAsking)
        throw new Error("the voyage's owner records are unreadable");
      return resolve(db, sessionId);
    },
  );
  cleanups.push(() => spy.mockRestore());
  const governanceWrites = {
    safety: () => ({ coverage: { state: "complete" } }),
    async record() {},
  } as unknown as GovernanceWrites;
  const as = mount(
    f,
    createNetworkGrantRoutes({
      db: f.db,
      governanceWrites,
      isPrincipalValid: (principal) => f.host.isPrincipalValid(principal),
      owns: ownsOn(f),
    }),
  );
  for (const [label, outsider] of outsiders(f)) {
    expect(
      await said(await as(outsider).get(`/sessions/${SESSION}/network-grants`), SESSION, UNKNOWN),
      `${label}_UNREAD_GRANTS_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).get(`/sessions/${UNKNOWN}/network-grants`)));
    expect(
      await said(
        await as(outsider).delete(`/sessions/${SESSION}/network-grants/ng-voyage`),
        SESSION,
        UNKNOWN,
      ),
      `${label}_UNREAD_GRANT_REVOKE_ANSWERED_AS_UNKNOWN`,
    ).toEqual(
      await said(await as(outsider).delete(`/sessions/${UNKNOWN}/network-grants/ng-voyage`)),
    );
  }
  expect(owners, "FOREIGN_GRANT_OWNER_NOT_READ").not.toContain(SESSION);
  outsiderAsking = false;
  const own = await as(f.home).get(`/sessions/${SESSION}/network-grants`);
  expect(own.status, "HOME_STILL_LISTS_THE_GRANTS").toBe(200);
  expect(owners, "HOME_GRANT_OWNER_READ").toContain(SESSION);
});

/**
 * The Google read grants ask whose chat it is before its read context is computed (#5939 audit O1): a context that
 * fails for another account's chat would answer 503 instead of the unknown 404. Every usable principal is admitted as
 * a Google owner here, so the chat's account is the only gate under test; `owns` is `createApp`'s.
 */
test("another account's Google read grants are listed and ended as an unknown chat's, and its read context is never computed", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const store = createGoogleReadGrants(f.db);
  const AT = Date.parse("2026-07-12T09:00:00Z");
  const contextOf = (principalId: string, sessionId: string): GoogleReadGrantContext => ({
    sessionId,
    principalId,
    brainId: "ithaca",
    accountIdentity: "odysseus-account",
    hostEpoch: "ithaca-host",
    policyHash: "ithaca-policy",
    now: AT,
    authorized: true,
  });
  store.grant(contextOf(f.home.id, SESSION), "gmail.search", "grant-voyage");
  const outsiderIds = new Set([f.penelope.id, f.mentor.id]);
  /** Every read context computed, as [chat, caller]. One of the voyage for an outsider fails. */
  const computed: [string, string][] = [];
  const ended: string[] = [];
  const grants = Object.create(store, {
    end: {
      value: (sessionId: string, principalId: string, brainId: string, grantId: string) => {
        ended.push(sessionId);
        return store.end(sessionId, principalId, brainId, grantId);
      },
    },
  }) as typeof store;
  const as = mount(
    f,
    createGoogleReadGrantRoutes({
      brainId: "ithaca",
      store: grants,
      authorized: (id) => {
        const principal = resolvePrincipal(f.db, id);
        return principal !== null && isUsablePrincipal(principal, Date.now());
      },
      owns: (id, sessionId) => {
        const chat = resolveChat(f.db, { sessionId });
        return (
          !("refused" in chat) &&
          chatOwnedBy(f.db, chat, id) &&
          !f.host.catalog.chatRetired?.({ sessionId })
        );
      },
      context: async (principalId, sessionId) => {
        computed.push([sessionId, principalId]);
        if (sessionId === SESSION && outsiderIds.has(principalId))
          throw new Error("the voyage's Google account is unreadable");
        return contextOf(principalId, sessionId);
      },
    }),
  );
  const path = (sessionId: string) => `/sessions/${sessionId}/google/read-grants`;

  for (const [label, outsider] of outsiders(f)) {
    const unknown = await said(await as(outsider).get(path(UNKNOWN)));
    expect(unknown, `${label}_UNKNOWN_GOOGLE_GRANTS_ARE_404`).toEqual({
      status: 404,
      headers: { "cache-control": "private, no-store", "content-type": "application/json" },
      body: JSON.stringify({ error: "Session unavailable." }),
    });
    expect(
      await said(await as(outsider).get(path(SESSION))),
      `${label}_GOOGLE_GRANTS_ANSWERED_AS_UNKNOWN`,
    ).toEqual(unknown);
    expect(
      await said(await as(outsider).post(`${path(SESSION)}/end`, { id: "grant-voyage" })),
      `${label}_GOOGLE_GRANT_END_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).post(`${path(UNKNOWN)}/end`, { id: "grant-voyage" })));
  }
  expect(
    computed.filter(([, caller]) => outsiderIds.has(caller)),
    "FOREIGN_GOOGLE_CONTEXT_NOT_COMPUTED",
  ).toEqual([]);
  expect(ended, "FOREIGN_GOOGLE_GRANT_NOT_ENDED").toEqual([]);

  // Another login of the owner's account lists its grant on the chat and ends it.
  const own = await as(f.home).get(path(SESSION));
  expect(own.status, "HOME_LISTS_THE_GOOGLE_GRANTS").toBe(200);
  expect(
    ((await own.json()) as { grants: { id: string }[] }).grants.map((grant) => grant.id),
    "HOME_GOOGLE_GRANT_LIST",
  ).toEqual(["grant-voyage"]);
  expect(computed, "HOME_GOOGLE_CONTEXT_COMPUTED").toEqual([[SESSION, f.home.id]]);
  expect(
    await (await as(f.home).post(`${path(SESSION)}/end`, { id: "grant-voyage" })).json(),
    "HOME_ENDS_THE_GOOGLE_GRANT",
  ).toEqual({ ended: true });
});

/** A real turn journal and history operations on the fixture's chat: the ship's turn changed one file. */
async function journalOn(f: OwnershipFixture) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-journal-ownership-"));
  const brain = join(root, "brain"),
    path = join(root, "ui.db");
  mkdirSync(brain);
  writeFileSync(join(brain, "logbook.md"), "Ithaca lies west.\n");
  const native = createNativeJournalFixture(brain, root);
  const db = createUiDb(path);
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath: path,
    objectsRoot: join(root, "objects"),
  });
  const reverts = createTurnReverts(db, {
    brainPath: brain,
    journal,
    gate: createWriterGate(db, brain, { pollMs: 1 }),
    lock: createKeyedLock(),
    // As `createApp`: a usable owner or ambient principal.
    isAuthorized: (id) => {
      const principal = resolvePrincipal(f.db, id);
      return (
        !!principal &&
        ["owner", "ambient"].includes(principal.kind) &&
        isUsablePrincipal(principal, Date.now())
      );
    },
    refresh: () => {},
  });
  cleanups.push(async () => {
    await journal.close();
    await native.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const turn = async (turnId: string, principal: Principal, file: string, text: string) => {
    await journal.begin(
      turnId,
      {
        sessionId: SESSION,
        actor: "interactive",
        principalId: principal.id,
        model: null,
        profile: "governed",
        policyHash: null,
      },
      (error) => {
        throw error;
      },
    );
    writeFileSync(join(brain, file), text);
    await journal.finish(turnId);
  };
  await turn("voyage-turn", f.ship, "logbook.md", "Ithaca lies west; the suitors wait.\n");
  // A turn Mentor ran on the ship's chat before #5931 refused another account's message.
  await turn("mentor-turn", f.mentor, "mentor.md", "Telemachus sails for Pylos.\n");
  return { brain, journal, reverts };
}

test("another account's turn journal reads as an unknown chat's, and none of it is read", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const { journal } = await journalOn(f);
  const sequence = journal.details(SESSION, "voyage-turn")!.changes[0]!.sequence;
  const details = spyOn(journal, "details");
  const version = spyOn(journal, "version");
  cleanups.push(() => (details.mockRestore(), version.mockRestore()));
  const as = mount(f, createJournalRoutes({ journal, owns: ownsOn(f) }));
  const paths = (session: string, turn: string) => [
    `/sessions/${session}/turns/${turn}/journal`,
    `/sessions/${session}/turns/${turn}/journal/${sequence}/preview`,
    `/sessions/${session}/turns/${turn}/journal/${sequence}/after`,
  ];

  for (const [label, outsider] of outsiders(f))
    for (const turn of ["voyage-turn", "mentor-turn"]) {
      const foreign = paths(SESSION, turn),
        unknown = paths(UNKNOWN, turn);
      for (const [index, route] of ["JOURNAL", "PREVIEW", "VERSION"].entries())
        expect(
          await said(await as(outsider).get(foreign[index]!), SESSION, UNKNOWN),
          `${label}_${turn.toUpperCase()}_${route}_ANSWERED_AS_UNKNOWN`,
        ).toEqual(await said(await as(outsider).get(unknown[index]!)));
    }
  expect(
    [...details.mock.calls, ...version.mock.calls].filter(([session]) => session === SESSION),
    "FOREIGN_JOURNAL_NOT_READ",
  ).toEqual([]);

  // Another login of the owner's account reads the turn's journal and its retained version.
  const [own, , after] = paths(SESSION, "voyage-turn");
  const read = (await (await as(f.home).get(own!)).json()) as { changes: { path: string }[] };
  expect(
    read.changes.map((change) => change.path),
    "HOME_READS_THE_JOURNAL",
  ).toContain("logbook.md");
  expect(await (await as(f.home).get(after!)).text(), "HOME_READS_THE_VERSION").toBe(
    "Ithaca lies west; the suitors wait.\n",
  );
});

test("another account's code history reads and reverts as an unknown chat's, and none of it is read or started", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const { journal } = await journalOn(f);
  const OPERATION = "0d1550e5-7a3e-4c1a-9e57-1aca0000ea5e";
  const asked: string[] = [];
  // A checkout receipt on the voyage's turn, and an earlier code revert of it.
  const preview = spyOn(journal, "codePreview").mockImplementation(async (sessionId) => {
    asked.push(`preview:${sessionId}`);
    if (sessionId !== SESSION) throw new Error("checkout receipt unavailable");
    return { checkout: "ithaca-ship", diff: "+ Ithaca lies west" } as never;
  });
  cleanups.push(() => preview.mockRestore());
  const codeHistory = {
    read(id: string, _principalId: string, sessionId: string) {
      asked.push(`read:${sessionId}`);
      return sessionId === SESSION ? { id, status: "restored" } : null;
    },
    async revert(id: string, _principalId: string, sessionId: string) {
      asked.push(`revert:${sessionId}`);
      if (sessionId !== SESSION) throw new Error("checkout receipt unavailable");
      return { id, status: "restored" };
    },
  } as unknown as CodeChangeHistory;
  const as = mount(f, createJournalRoutes({ journal, codeHistory, owns: ownsOn(f) }));
  const code = (session: string) => `/sessions/${session}/turns/voyage-turn/journal/code`;
  const asks = asked.length;

  // Mentor is no human owner: every code route refuses it first, for any chat.
  for (const [label, outsider] of outsiders(f)) {
    expect(
      await said(
        await as(outsider).get(`${code(SESSION)}/preview?checkout=ithaca-ship`),
        SESSION,
        UNKNOWN,
      ),
      `${label}_CODE_PREVIEW_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).get(`${code(UNKNOWN)}/preview?checkout=ithaca-ship`)));
    expect(
      await said(await as(outsider).get(`${code(SESSION)}/revert/${OPERATION}`), SESSION, UNKNOWN),
      `${label}_CODE_REVERT_READ_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).get(`${code(UNKNOWN)}/revert/${OPERATION}`)));
    const body = { id: OPERATION, checkout: "ithaca-ship" };
    expect(
      await said(await as(outsider).post(`${code(SESSION)}/revert`, body), SESSION, UNKNOWN),
      `${label}_CODE_REVERT_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).post(`${code(UNKNOWN)}/revert`, body)));
  }
  expect(
    asked.slice(asks).filter((entry) => entry.endsWith(`:${SESSION}`)),
    "FOREIGN_CODE_HISTORY_NOT_READ",
  ).toEqual([]);
  expect(
    (await as(f.penelope).get(`${code(UNKNOWN)}/preview?checkout=ithaca-ship`)).status,
    "UNKNOWN_CODE_PREVIEW_IS_409",
  ).toBe(409);

  // Another login of the owner's account previews, reads and reverts the chat's code history.
  expect(
    await (await as(f.home).get(`${code(SESSION)}/preview?checkout=ithaca-ship`)).json(),
    "HOME_PREVIEWS_THE_CODE",
  ).toEqual({ checkout: "ithaca-ship", diff: "+ Ithaca lies west" });
  expect(
    await (await as(f.home).get(`${code(SESSION)}/revert/${OPERATION}`)).json(),
    "HOME_READS_THE_CODE_REVERT",
  ).toEqual({ id: OPERATION, status: "restored" });
  expect(
    await (
      await as(f.home).post(`${code(SESSION)}/revert`, { id: OPERATION, checkout: "ithaca-ship" })
    ).json(),
    "HOME_REVERTS_THE_CODE",
  ).toEqual({ id: OPERATION, status: "restored" });
});

test("another account's history operations plan, start and reconcile as an unknown chat's, and nothing of it is read or changed", async () => {
  const f = await ownershipFixture(cleanups);
  const ship = await f.device(f.ship);
  await finishedChat(f, ship, "Set sail for Ithaca");
  const { brain, journal, reverts } = await journalOn(f);
  const as = mount(f, createTurnRevertRoutes(reverts, ownsOn(f)));
  const revert = (session: string) => `/sessions/${session}/turns/voyage-turn/revert`;
  const logbook = () => readFileSync(join(brain, "logbook.md"), "utf8");
  const details = spyOn(journal, "details");
  cleanups.push(() => details.mockRestore());

  for (const [label, outsider] of outsiders(f)) {
    expect(
      await said(await as(outsider).get(`${revert(SESSION)}/plan`), SESSION, UNKNOWN),
      `${label}_REVERT_PLAN_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).get(`${revert(UNKNOWN)}/plan`)));
    const body = { id: "penelope_revert_0001" };
    expect(
      await said(await as(outsider).post(revert(SESSION), body), SESSION, UNKNOWN),
      `${label}_REVERT_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await as(outsider).post(revert(UNKNOWN), body)));
  }
  expect(
    details.mock.calls.filter(([session]) => session === SESSION),
    "FOREIGN_HISTORY_NOT_READ",
  ).toEqual([]);
  expect(logbook(), "FOREIGN_REVERT_CHANGES_NOTHING").toBe("Ithaca lies west; the suitors wait.\n");
  expect(
    (await said(await as(f.penelope).get(`${revert(UNKNOWN)}/plan`))).status,
    "UNKNOWN_PLAN_IS_409",
  ).toBe(409);

  // A revert Penelope started on the ship's chat before #5939 refused it: neither its receipt nor a replay of its
  // identity is answered, as for a chat she never reached.
  const before = await reverts.start(f.penelope.id, SESSION, "voyage-turn", {
    id: "penelope_before_5939",
  });
  await reverts.idle(before.id);
  const penelope = as(f.penelope);
  expect(
    await said(await penelope.get(revert(SESSION)), SESSION, UNKNOWN),
    "PENELOPE_LATEST_RECEIPT_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await penelope.get(revert(UNKNOWN))));
  expect(
    await said(await penelope.get(`${revert(SESSION)}/${before.id}`), SESSION, UNKNOWN),
    "PENELOPE_RECEIPT_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await penelope.get(`${revert(UNKNOWN)}/${before.id}`)));
  expect(
    await said(await penelope.post(revert(SESSION), { id: before.id }), SESSION, UNKNOWN),
    "PENELOPE_REPLAY_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await penelope.post(revert(UNKNOWN), { id: before.id })));
  expect(
    await (await penelope.get(revert(UNKNOWN))).json(),
    "UNKNOWN_LATEST_RECEIPT_IS_NULL",
  ).toEqual({ receipt: null });

  // Another login of the owner's account plans and starts the chat's history operation.
  const plan = (await (await as(f.home).get(`${revert(SESSION)}/plan`)).json()) as {
    paths: { path: string }[];
  };
  expect(
    plan.paths.map((path) => path.path),
    "HOME_PLANS_THE_REVERT",
  ).toContain("logbook.md");
  const started = await as(f.home).post(revert(SESSION), { id: "odysseus_revert_0001" });
  expect(started.status, "HOME_STARTS_THE_REVERT").toBe(202);
  expect(
    (await (await as(f.home).get(revert(SESSION))).json()).receipt.id,
    "HOME_READS_ITS_RECEIPT",
  ).toBe("odysseus_revert_0001");
});

/**
 * Through `createApp` itself, in password mode: the composition root hands `mayActOnSession` to these routes, so
 * Mentor's agent login is answered as for an unknown chat while Odysseus's second login reads it.
 */
test("createApp answers another account's profile and network grants as an unknown chat's, and the owner's second login as before", async () => {
  const SECRET = "session-routes-ownership-audit-secret-0123456789";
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
      return [];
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
  // Two chats as typed requests from the ship store them. The voyage's dialogue owner is the ship's; on the hall, a
  // voice start of Mentor's before #5939 refused one wrote his.
  const HALL = "hall-of-aeolus";
  seedServingDb(t.app.db, (db) => {
    for (const [id, speaker] of [
      [SESSION, ship!],
      [HALL, mentor],
    ] as const) {
      db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'Set sail for Ithaca',1,2,'fixture')",
        [id],
      );
      db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [id, ship!.id, principalAccount(db, ship!.id)],
      );
      db.run(
        "INSERT INTO dialogue_owners(id,principal_id,principal_account,session_id,coverage,created_at) VALUES (?,?,?,?,'complete',0)",
        [`${id}-owner`, speaker.id, principalAccount(db, speaker.id), id],
      );
    }
  });
  const get = async (principalId: string, path: string) =>
    t.fetch(`/api${path}`, {
      headers: {
        cookie: (await generateSignedCookie("brain_ui_session", principalId, SECRET)).split(
          ";",
        )[0]!,
      },
    });

  for (const route of ["profile", "network-grants"])
    expect(
      await said(await get(mentor.id, `/sessions/${SESSION}/${route}`), SESSION, UNKNOWN),
      `APP_${route.toUpperCase()}_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await get(mentor.id, `/sessions/${UNKNOWN}/${route}`)));
  expect(
    await said(await get(mentor.id, `/sessions/${HALL}/network-grants`), HALL, UNKNOWN),
    "APP_MIXED_CHAT_GRANTS_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await get(mentor.id, `/sessions/${UNKNOWN}/network-grants`)));

  expect(
    (await get(home!.id, `/sessions/${SESSION}/profile`)).status,
    "APP_HOME_READS_THE_PROFILE",
  ).toBe(200);
  expect(
    (await get(home!.id, `/sessions/${SESSION}/network-grants`)).status,
    "APP_HOME_LISTS_THE_GRANTS",
  ).toBe(200);
});

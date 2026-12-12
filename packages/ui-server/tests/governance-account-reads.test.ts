/**
 * Governance events, roadblocks and a turn's Apify spend answer only the caller's account (#5946), by the rules the
 * session routes and the Activity record follow: an event of a chat reaches the chat's account (`mayActOnSession`,
 * #5931, #5939), and one no chat holds is host material, for the host's owner only (#5933); a roadblock episode is its
 * turn's run's, placed as `query_activity` places it (#5942); a turn's spend in another account's chat reads as an
 * unknown session's. Each answer for another account's chat is compared with an unknown id's, field for field.
 *
 * The cast is #4594's, #5931's and #5939's (`helpers/session-ownership-fixture.ts`): Odysseus on the ship and at
 * Ithaca (one account, two logins), Penelope as a proxy user and Mentor as a delegated agent (each its own account).
 * The last test goes through `createApp` itself, so the wiring that hands the rules to the routes is proven too.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";
import {
  apifyBrainId,
  createApifyRuns,
  openApifyLedger,
  type ApifyAuthority,
  type ApifyLedger,
  type ApifyReservation,
} from "@schlessera/brain-apify/internal";
import { runActivityQuery } from "../src/activity/query";
import { createActivityRuntime } from "../src/activity/runtime";
import { createActivityStore, type ActivityStore } from "../src/activity/store";
import type { AppEnv } from "../src/app-env";
import { apifyLedgerPath } from "../src/config/env";
import {
  ambientPrincipalId,
  createPrincipal,
  isUsablePrincipal,
  resolvePrincipal,
  type Principal,
} from "../src/db/principals";
import * as eventsModule from "../src/governance/events";
import { recordGovernanceEvent, type GovernanceEventPayload } from "../src/governance/events";
import { principalAccount } from "../src/middleware/account-partition";
import { createRecordingLoggerProvider, type LogReader } from "../src/observability";
import { createApifyRoutes } from "../src/routes/apify";
import { createGovernanceRoutes, type GovernanceRoutesDeps } from "../src/routes/governance";
import { hostActivityViewer } from "../src/ws/activity-viewer";
import { mayActOnSession } from "../src/ws/session-recovery";
import { httpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed.js";
import {
  ownershipFixture,
  SESSION,
  UNKNOWN,
  type OwnershipFixture,
} from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Penelope's chat and Mentor's chat; the voyage (`SESSION`) is Odysseus's, started on the ship. */
const LOOM = "loom-of-penelope";
const HALL = "hall-of-mentor";

/**
 * Everything an HTTP answer says: its status, its headers and its body. `content-length` is dropped: it follows the
 * body, which the comparison already covers.
 */
async function said(response: Response) {
  const headers = Object.fromEntries(
    [...response.headers.entries()].filter(([name]) => name !== "content-length"),
  );
  return { status: response.status, headers, body: await response.text() };
}

/** Each chat as a typed request stores it: its row and its creator binding (#3337). */
function seedChats(f: OwnershipFixture) {
  for (const [id, owner] of [
    [SESSION, f.ship],
    [LOOM, f.penelope],
    [HALL, f.mentor],
  ] as const) {
    f.db.run(
      "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,?,1,1,'fake')",
      [id, `The ${id.replaceAll("-", " ")}`],
    );
    f.db.run(
      "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
      [id, owner.id, principalAccount(f.db, owner.id)],
    );
  }
}

/** One governance event of chat `sessionId` (null: of no chat), named by its turn. */
function record(f: OwnershipFixture, sessionId: string | null, turnId: string) {
  recordGovernanceEvent(f.db, {
    kind: "strict_fallback",
    payload: { path: ".claude/settings.json", reason: "symlink" },
    sessionId,
    turnId,
    actor: sessionId === null ? "server" : "interactive",
    model: null,
    profile: "strict",
  });
}

/** Every chat's events and the host's, interleaved, in id order. */
const EVENTS: [string | null, string][] = [
  [null, "harbour-1"],
  [LOOM, "loom-1"],
  [SESSION, "voyage-1"],
  [HALL, "hall-1"],
  [LOOM, "loom-2"],
  [null, "harbour-2"],
  [SESSION, "voyage-2"],
  [HALL, "hall-2"],
  [SESSION, "voyage-3"],
  [LOOM, "loom-3"],
  [null, "harbour-3"],
];
/** What each account reads of `EVENTS`. */
const READS = {
  odysseus: ["harbour-1", "voyage-1", "harbour-2", "voyage-2", "voyage-3", "harbour-3"],
  penelope: ["loom-1", "loom-2", "loom-3"],
  mentor: ["hall-1", "hall-2"],
};

/**
 * The governance routes over the fixture's host and database, mounted as `createApp` mounts them; the caller names
 * itself by header. `overrides` replaces a rule, for a test of what a failing one does. `logs` holds what the routes
 * recorded.
 */
function governance(f: OwnershipFixture, overrides: Partial<GovernanceRoutesDeps> = {}) {
  const store = createActivityStore(f.db, { writer: "ithaca-seed" });
  const logs = createRecordingLoggerProvider();
  const http = new Hono<AppEnv>();
  http.use("*", async (c, next) => {
    const id = c.req.header("x-odysseus-principal");
    const principal = id ? resolvePrincipal(f.db, id) : null;
    if (principal) c.set("principal", principal);
    await next();
  });
  http.route(
    "/api",
    createGovernanceRoutes({
      db: f.db,
      owns: (sessionId, principalId) => mayActOnSession(f.host, sessionId, principalId),
      hostOwner: (principal) => f.host.googleOwner?.(principal) === true,
      viewer: (principal) => hostActivityViewer(f.host, principal),
      store,
      log: logs.getLogger("governance"),
      ...overrides,
    }),
  );
  const get = (principal: Principal, path: string) =>
    http.request(`/api${path}`, { headers: { "x-odysseus-principal": principal.id } });
  return { store, get, logs };
}

/** What each WARN recorded names: its attributes, in emit order. */
const warned = (logs: LogReader) => logs.find({ severity: "WARN" }).map((log) => log.attributes);

/** Every chat, turn and run id the fixtures name, and an event payload: none may reach a record. */
const NEVER_RECORDED = [
  SESSION,
  LOOM,
  HALL,
  "voyage-1",
  "loom-1",
  "hall-1",
  "harbour-1",
  "ship-voyage",
  "home-council",
  "penelope-loom",
  "mentor-counsel",
  "argo-unplaced",
  ".claude/settings.json",
];

/** Whether anything a record holds names a chat, a turn, a run or a payload. */
function recordsNothingOfAChat(logs: LogReader, label: string) {
  const text = JSON.stringify(logs.records());
  for (const id of NEVER_RECORDED) expect(text.includes(id), `${label}_NAMES_NO_${id}`).toBe(false);
}

type Page = { events: { id: number; turnId: string }[]; nextAfter: number | null };

/** The turns of the events a read answered. */
async function turns(response: Response): Promise<string[]> {
  expect(response.status, "EVENTS_READ_STATUS").toBe(200);
  return ((await response.json()) as Page).events.map((event) => event.turnId);
}

test("a proxy user and a delegated agent read only their own chats' events, and an owner its account's and host material", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  for (const [sessionId, turnId] of EVENTS) record(f, sessionId, turnId);
  const { get } = governance(f);

  expect(
    await turns(await get(f.penelope, "/governance/events")),
    "PENELOPE_READS_ONLY_OWN_EVENTS",
  ).toEqual(READS.penelope);
  expect(
    await turns(await get(f.mentor, "/governance/events")),
    "MENTOR_READS_ONLY_OWN_EVENTS",
  ).toEqual(READS.mentor);
  for (const [label, login] of [
    ["SHIP", f.ship],
    ["HOME", f.home],
  ] as const)
    expect(
      await turns(await get(login, "/governance/events")),
      `${label}_READS_ITS_ACCOUNT_AND_HOST_MATERIAL`,
    ).toEqual(READS.odysseus);

  // A filter narrows what the caller may read; it never widens it.
  expect(
    await turns(await get(f.home, `/governance/events?session=${SESSION}`)),
    "HOME_READS_THE_VOYAGE_BY_SESSION",
  ).toEqual(["voyage-1", "voyage-2", "voyage-3"]);
  expect(
    await turns(await get(f.penelope, "/governance/events?turn=voyage-1")),
    "PENELOPE_READS_NO_FOREIGN_TURN",
  ).toEqual([]);
  expect(
    await turns(await get(f.mentor, "/governance/events?turn=harbour-1&kind=strict_fallback")),
    "MENTOR_READS_NO_HOST_MATERIAL_BY_TURN",
  ).toEqual([]);
});

test("another account's chat in ?session= is answered exactly as an unknown id, and none of its events are read", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  for (const [sessionId, turnId] of EVENTS) record(f, sessionId, turnId);
  const { get } = governance(f);
  const reads = spyOn(eventsModule, "queryGovernanceEvents");
  cleanups.push(() => reads.mockRestore());

  for (const [label, caller, foreign] of [
    ["PENELOPE", f.penelope, SESSION],
    ["PENELOPE_HALL", f.penelope, HALL],
    ["MENTOR", f.mentor, SESSION],
    ["HOME", f.home, LOOM],
  ] as const)
    for (const extra of ["", "&kind=strict_fallback&limit=1", "&turn=voyage-1&after=1"]) {
      const before = reads.mock.calls.length;
      const answer = await said(await get(caller, `/governance/events?session=${foreign}${extra}`));
      const foreignReads = reads.mock.calls.length - before;
      const unknown = await said(
        await get(caller, `/governance/events?session=${UNKNOWN}${extra}`),
      );
      expect(unknown, `${label}_UNKNOWN_SESSION_IS_AN_EMPTY_PAGE`).toEqual({
        status: 200,
        headers: { "cache-control": "no-store", "content-type": "application/json" },
        body: JSON.stringify({ events: [], nextAfter: null }),
      });
      expect(answer, `${label}_FOREIGN_SESSION_ANSWERED_AS_UNKNOWN`).toEqual(unknown);
      expect(foreignReads, `${label}_FOREIGN_SESSION_EVENTS_NOT_READ`).toBe(0);
    }
});

test("a page holds limit events the caller may read, with hidden ones before, between and after, and nextAfter visits each once", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  // More of Mentor's events than one read of the table takes lie between Penelope's second and third.
  const gale = Array.from({ length: 250 }, (_, n) => `hall-gale-${n}`);
  const order: [string | null, string][] = [
    ...EVENTS.slice(0, 9),
    ...gale.map((turnId) => [HALL, turnId] as [string, string]),
    ...EVENTS.slice(9),
  ];
  for (const [sessionId, turnId] of order) record(f, sessionId, turnId);
  const { get } = governance(f);

  /** Every page `caller` reads at `limit`, following `nextAfter` from the start. */
  const walk = async (caller: Principal, limit: number) => {
    const pages: string[][] = [];
    let after = 0;
    for (;;) {
      const response = await get(caller, `/governance/events?limit=${limit}&after=${after}`);
      const page = (await response.json()) as Page;
      pages.push(page.events.map((event) => event.turnId));
      if (page.nextAfter === null) return pages;
      expect(page.nextAfter, "NEXT_AFTER_IS_THE_PAGE_LAST_EVENT").toBe(page.events.at(-1)!.id);
      after = page.nextAfter;
    }
  };

  expect(await walk(f.penelope, 2), "PAGE_HOLDS_LIMIT_READABLE_EVENTS").toEqual([
    ["loom-1", "loom-2"],
    ["loom-3"],
  ]);
  expect(await walk(f.penelope, 3), "FULL_LAST_PAGE_IS_FOLLOWED_BY_AN_EMPTY_ONE").toEqual([
    ["loom-1", "loom-2", "loom-3"],
    [],
  ]);
  for (const [label, caller, readable, limits] of [
    ["PENELOPE", f.penelope, READS.penelope, [1, 2, 4]],
    ["HOME", f.home, READS.odysseus, [1, 2, 4]],
    ["MENTOR", f.mentor, ["hall-1", "hall-2", ...gale], [100]],
  ] as const)
    for (const limit of limits) {
      const pages = await walk(caller, limit);
      expect(
        pages.slice(0, -1).every((page) => page.length === limit),
        `${label}_EVERY_PAGE_BUT_THE_LAST_HOLDS_${limit}`,
      ).toBe(true);
      expect(pages.flat(), `${label}_PAGING_BY_${limit}_VISITS_EACH_EVENT_ONCE`).toEqual([
        ...readable,
      ]);
    }
});

test("an unreadable chat ownership hides only that chat's events, and an unreadable host owner only host material", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  for (const [sessionId, turnId] of EVENTS) record(f, sessionId, turnId);
  const { get } = governance(f);
  const owned = f.host.catalog.sessionOwnedBy!;
  const read = spyOn(f.host.catalog, "sessionOwnedBy").mockImplementation(
    (sessionId, principalId) => {
      if (sessionId === SESSION) throw new Error("the voyage's ownership rows are unreadable");
      return owned(sessionId, principalId);
    },
  );
  cleanups.push(() => read.mockRestore());
  expect(
    await turns(await get(f.home, "/governance/events")),
    "UNREADABLE_OWNERSHIP_HIDES_ONLY_THAT_CHAT",
  ).toEqual(["harbour-1", "harbour-2", "harbour-3"]);
  expect(
    await said(await get(f.home, `/governance/events?session=${SESSION}`)),
    "UNREADABLE_OWNERSHIP_SESSION_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await get(f.home, `/governance/events?session=${UNKNOWN}`)));
  read.mockRestore();

  const unreadable = governance(f, {
    hostOwner: () => {
      throw new Error("the principal rows are unreadable");
    },
  });
  expect(
    await turns(await unreadable.get(f.home, "/governance/events")),
    "UNREADABLE_HOST_OWNER_HIDES_ONLY_HOST_MATERIAL",
  ).toEqual(["voyage-1", "voyage-2", "voyage-3"]);
});

/**
 * A chat with no ownership record is the owner's account's in the host's auth mode (#5940, ruling A): under proxy
 * auth an owner login reads its events, and a proxy user and a delegated agent read them as an unknown chat's.
 */
test("a chat with no ownership record is the owner's account's: a proxy user and an agent read its events as an unknown chat's", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy" });
  seedChats(f);
  f.db.run(
    "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES ('aeolus-bag','The bag of winds',1,1,'fake')",
  );
  record(f, "aeolus-bag", "bag-1");
  const { get } = governance(f);
  expect(
    await turns(await get(f.home, "/governance/events?session=aeolus-bag")),
    "HOME_READS_THE_UNOWNED_CHAT",
  ).toEqual(["bag-1"]);
  for (const [label, caller] of [
    ["PENELOPE", f.penelope],
    ["MENTOR", f.mentor],
  ] as const) {
    expect(
      await said(await get(caller, "/governance/events?session=aeolus-bag")),
      `${label}_UNOWNED_CHAT_ANSWERED_AS_UNKNOWN`,
    ).toEqual(await said(await get(caller, `/governance/events?session=${UNKNOWN}`)));
    expect(
      await turns(await get(caller, "/governance/events")),
      `${label}_READS_NONE_OF_THE_UNOWNED_CHAT`,
    ).not.toContain("bag-1");
  }
});

/** One roadblock episode, signed with whose turn it is. */
function roadblock(signature: string): GovernanceEventPayload<"roadblock"> {
  return {
    category: "retry",
    family: "ithaca",
    signature,
    failures: [{ toolCallId: null, category: "retry", signature }],
    resolution: null,
    remedy: "capability",
    waste: { tokens: null, costUsd: null, ms: 10 },
    eventIds: [],
  };
}

/** Each account's finished turn with a roadblock, and episodes no turn or no record places. */
function seedRoadblocks(f: OwnershipFixture, store: ActivityStore) {
  const episode = (turnId: string | null, signature: string) =>
    recordGovernanceEvent(f.db, {
      kind: "roadblock",
      payload: roadblock(signature),
      sessionId: null,
      turnId,
      actor: turnId === null ? "server" : "interactive",
      model: null,
      profile: null,
    });
  const finished = (runId: string, principal: Principal, signature: string) => {
    store.startSpan({
      spanId: `${runId}:root`,
      runId,
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: `${runId}-session`,
      principalId: principal.id,
    });
    store.endSpan(`${runId}:root`, { outcome: "error", reason: "the turn stalled" });
    store.rollupRun(runId);
    episode(runId, signature);
  };
  finished("ship-voyage", f.ship, "odysseus:the bow will not string");
  finished("home-council", f.home, "odysseus:the suitors gather");
  finished("penelope-loom", f.penelope, "penelope:the shroud unravels");
  finished("mentor-counsel", f.mentor, "mentor:counsel unheeded");
  // Host material: an episode no turn names, and one of a turn no record places.
  episode(null, "harbour:the writer gate stuck");
  episode("argo-unplaced", "argo:no record names the turn");
}

const ROADBLOCK_QUERY = { hoursBack: 2160, remedy: "all", limit: 100 } as const;

/** What a roadblock report counts and names. */
function counted(report: {
  episodes: number;
  totalGroups: number;
  byCount: { signature: string; exampleTurnIds: string[] }[];
}) {
  return {
    episodes: report.episodes,
    totalGroups: report.totalGroups,
    signatures: report.byCount.map((group) => group.signature),
    turns: report.byCount.flatMap((group) => group.exampleTurnIds),
  };
}

test("roadblocks count only the caller's own turns' episodes, and an episode no turn names reaches the host's owner only", async () => {
  const f = await ownershipFixture(cleanups);
  const { store, get } = governance(f);
  seedRoadblocks(f, store);
  const report = async (caller: Principal) => {
    const response = await get(
      caller,
      `/governance/roadblocks?hoursBack=${ROADBLOCK_QUERY.hoursBack}&remedy=${ROADBLOCK_QUERY.remedy}&limit=${ROADBLOCK_QUERY.limit}`,
    );
    expect(response.status, "ROADBLOCKS_READ_STATUS").toBe(200);
    return response.json();
  };

  expect(counted(await report(f.penelope)), "PENELOPE_COUNTS_ONLY_OWN_EPISODES").toEqual({
    episodes: 1,
    totalGroups: 1,
    signatures: ["penelope:the shroud unravels"],
    turns: ["penelope-loom"],
  });
  expect(counted(await report(f.mentor)), "MENTOR_COUNTS_ONLY_OWN_EPISODES").toEqual({
    episodes: 1,
    totalGroups: 1,
    signatures: ["mentor:counsel unheeded"],
    turns: ["mentor-counsel"],
  });
  for (const [label, login] of [
    ["SHIP", f.ship],
    ["HOME", f.home],
  ] as const)
    expect(counted(await report(login)), `${label}_COUNTS_ITS_ACCOUNT_AND_HOST_MATERIAL`).toEqual({
      episodes: 4,
      totalGroups: 4,
      signatures: [
        "argo:no record names the turn",
        "harbour:the writer gate stuck",
        "odysseus:the bow will not string",
        "odysseus:the suitors gather",
      ],
      turns: ["argo-unplaced", "ship-voyage", "home-council"],
    });

  // The caller's REST report is what its own turn's `query_activity` counts (#5942).
  for (const [label, caller] of [
    ["PENELOPE", f.penelope],
    ["MENTOR", f.mentor],
    ["HOME", f.home],
  ] as const)
    expect(await report(caller), `${label}_REST_REPORT_MATCHES_QUERY_ACTIVITY`).toEqual(
      runActivityQuery(
        f.db,
        store,
        { scope: "roadblocks", ...ROADBLOCK_QUERY },
        hostActivityViewer(f.host, caller),
      ),
    );
});

test("an unreadable run placement hides only its episode, and a reader that cannot be built reads an empty report", async () => {
  const f = await ownershipFixture(cleanups);
  const { store, get } = governance(f);
  seedRoadblocks(f, store);
  const place = store.runPrincipal!.bind(store);
  const read = spyOn(store, "runPrincipal").mockImplementation((runId) => {
    if (runId === "ship-voyage") throw new Error("the voyage's run is unreadable");
    return place(runId);
  });
  cleanups.push(() => read.mockRestore());
  const query = "/governance/roadblocks?hoursBack=2160&remedy=all&limit=100";
  const home = await get(f.home, query);
  expect(home.status, "UNREADABLE_PLACEMENT_STATUS").toBe(200);
  expect(
    counted(await home.json()).signatures,
    "UNREADABLE_PLACEMENT_HIDES_ONLY_THAT_EPISODE",
  ).toEqual([
    "argo:no record names the turn",
    "harbour:the writer gate stuck",
    "odysseus:the suitors gather",
  ]);
  read.mockRestore();

  const unbuilt = governance(f, {
    viewer: () => {
      throw new Error("the host cannot say who reads");
    },
  });
  const empty = await unbuilt.get(f.home, query);
  expect(empty.status, "UNBUILT_READER_STATUS").toBe(200);
  expect(counted(await empty.json()), "UNBUILT_READER_READS_AN_EMPTY_REPORT").toEqual({
    episodes: 0,
    totalGroups: 0,
    signatures: [],
    turns: [],
  });
});

/**
 * A check a governance read cannot make is recorded where the host's owner sees it (#5946, AGENTS.md's containment
 * rule): one WARN per request, naming which check failed and the failure's class, and nothing of a chat, a turn or a
 * payload.
 */
test("a host-owner check the events read cannot make is recorded once per request, with its class and no chat", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  for (const [sessionId, turnId] of EVENTS) record(f, sessionId, turnId);
  const { get, logs } = governance(f, {
    hostOwner: () => {
      throw new TypeError("the principal rows are unreadable");
    },
  });

  // Three host-material events in one page: one record.
  expect(
    await turns(await get(f.home, "/governance/events")),
    "UNREADABLE_HOST_OWNER_STILL_READS_OWN_CHAT",
  ).toEqual(["voyage-1", "voyage-2", "voyage-3"]);
  expect(warned(logs), "UNREADABLE_HOST_OWNER_RECORDED_ONCE_PER_REQUEST").toEqual([
    { "governance.check": "host_owner", "error.class": "TypeError" },
  ]);
  // Each request records its own; one that meets no host material asks nothing and records nothing.
  await get(f.penelope, "/governance/events");
  expect(warned(logs).length, "UNREADABLE_HOST_OWNER_RECORDED_PER_REQUEST").toBe(2);
  await get(f.home, `/governance/events?session=${SESSION}`);
  expect(warned(logs).length, "NO_HOST_MATERIAL_NOTHING_RECORDED").toBe(2);
  recordsNothingOfAChat(logs, "HOST_OWNER_RECORD");
});

test("a roadblock report records an unreadable placement or audience and an unbuilt reader once per request, with no chat or turn", async () => {
  const f = await ownershipFixture(cleanups);
  const { store, get, logs } = governance(f);
  seedRoadblocks(f, store);
  const query = "/governance/roadblocks?hoursBack=2160&remedy=all&limit=100";
  const hostMaterial = ["argo:no record names the turn", "harbour:the writer gate stuck"];

  // Two placements fail in one report: one record.
  const place = store.runPrincipal!.bind(store);
  const read = spyOn(store, "runPrincipal").mockImplementation((runId) => {
    if (runId === "ship-voyage" || runId === "home-council")
      throw new RangeError("the voyage's runs are unreadable");
    return place(runId);
  });
  cleanups.push(() => read.mockRestore());
  expect(
    counted(await (await get(f.home, query)).json()).signatures,
    "UNREADABLE_PLACEMENTS_HIDE_ONLY_THEIR_EPISODES",
  ).toEqual(hostMaterial);
  expect(warned(logs), "UNREADABLE_PLACEMENT_RECORDED_ONCE_PER_REQUEST").toEqual([
    { "governance.check": "run_placement", "error.class": "RangeError" },
  ]);
  recordsNothingOfAChat(logs, "PLACEMENT_RECORD");
  read.mockRestore();

  // The account rule every placed run is read by fails: one record.
  logs.clear();
  const audience = spyOn(f.host, "audience").mockImplementation(() => () => {
    throw new SyntaxError("the account rows are unreadable");
  });
  cleanups.push(() => audience.mockRestore());
  expect(
    counted(await (await get(f.home, query)).json()).signatures,
    "UNREADABLE_AUDIENCE_HIDES_ONLY_PLACED_EPISODES",
  ).toEqual(hostMaterial);
  expect(warned(logs), "UNREADABLE_AUDIENCE_RECORDED_ONCE_PER_REQUEST").toEqual([
    { "governance.check": "run_audience", "error.class": "SyntaxError" },
  ]);
  recordsNothingOfAChat(logs, "AUDIENCE_RECORD");
  audience.mockRestore();

  // A reader that cannot be built: one record, and an empty report.
  const unbuilt = governance(f, {
    viewer: () => {
      throw new EvalError("the host cannot say who reads");
    },
  });
  expect(
    counted(await (await unbuilt.get(f.home, query)).json()).episodes,
    "UNBUILT_READER_STILL_EMPTY",
  ).toBe(0);
  expect(warned(unbuilt.logs), "UNBUILT_READER_RECORDED").toEqual([
    { "governance.check": "reader", "error.class": "EvalError" },
  ]);
  recordsNothingOfAChat(unbuilt.logs, "READER_RECORD");

  // A report whose every check reads records nothing.
  logs.clear();
  await get(f.home, query);
  expect(warned(logs), "READABLE_REPORT_RECORDS_NOTHING").toEqual([]);
});

test("query_activity records an unreadable run placement once per call, in the Activity runtime's log", async () => {
  const f = await ownershipFixture(cleanups);
  const logs = createRecordingLoggerProvider();
  const runtime = createActivityRuntime(f.db, { log: logs.getLogger("activity") });
  cleanups.push(() => runtime.close());
  seedRoadblocks(f, createActivityStore(f.db, { writer: "ithaca-seed" }));
  const place = runtime.store.runPrincipal!.bind(runtime.store);
  const read = spyOn(runtime.store, "runPrincipal").mockImplementation((runId) => {
    if (runId === "ship-voyage" || runId === "home-council")
      throw new RangeError("the voyage's runs are unreadable");
    return place(runId);
  });
  cleanups.push(() => read.mockRestore());

  const report = runtime.query(
    { scope: "roadblocks", ...ROADBLOCK_QUERY },
    { principalId: f.home.id, viewer: (principal) => hostActivityViewer(f.host, principal) },
  ) as Parameters<typeof counted>[0];
  expect(
    counted(report).signatures,
    "QUERY_ACTIVITY_UNREADABLE_PLACEMENTS_HIDE_ONLY_THEIR_EPISODES",
  ).toEqual(["argo:no record names the turn", "harbour:the writer gate stuck"]);
  expect(warned(logs), "QUERY_ACTIVITY_UNREADABLE_PLACEMENT_RECORDED_ONCE").toEqual([
    { "governance.check": "run_placement", "error.class": "RangeError" },
  ]);
  recordsNothingOfAChat(logs, "QUERY_ACTIVITY_RECORD");
});

const NOW = Date.parse("2026-07-12T09:00:00Z");
const BRAIN = "ithaca-brain";
/** Room for every reservation below. */
const WIDE = {
  run_micro: 10e6,
  turn_micro: 10e6,
  session_micro: 10e6,
  day_micro: 10e6,
  brain_day_micro: 10e6,
  max_runs_per_turn: 5,
  max_concurrent_runs: 5,
};
const reservation = (
  session_id: string,
  turn_id: string,
  digest: string,
  cap: number,
): ApifyReservation => ({
  account_id: "IthacaHousehold01",
  generation: "g1",
  brain_id: BRAIN,
  principal_id: "penelope",
  session_id,
  turn_id,
  proposal_digest: digest,
  actor_id: "SeaCharts01",
  build_id: "SeaBuild142",
  build_number: "1.4.2",
  profile_id: "sea-charts",
  input_sha256: "0".repeat(64),
  run_cap_micro: cap,
  request_micro: 0,
  storage_micro: 0,
  request_unit_micro: 0,
  deadline_at: NOW + 60_000,
  retention_seconds: 3600,
  timeout_secs: 60,
  memory_mbytes: 1024,
  items_bound: 10,
  max_result_items: 10,
  max_result_bytes: 10_000,
  status_budget: 1,
  result_budget: 1,
  abort_budget: 1,
});

/**
 * The Apify routes over the fixture's host and database, with a real ledger read through the real coverage. `seed`
 * reserves its runs; by default one of the voyage's turn and one of the loom's. The human-owner gate is `createApp`'s.
 */
function apify(
  f: OwnershipFixture,
  seed: (ledger: ApifyLedger) => void = (ledger) => {
    ledger.reserve(reservation(SESSION, "voyage-turn", "d1", 1_250_000), WIDE, NOW, 32);
    ledger.reserve(reservation(LOOM, "loom-turn", "d2", 500_000), WIDE, NOW, 32);
  },
) {
  const root = mkdtempSync(join(tmpdir(), "apify-spend-ownership-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brainPath = join(root, "brain");
  mkdirSync(brainPath);
  const ledgerPath = join(root, "ledger.sqlite");
  const ledger = openApifyLedger(ledgerPath);
  cleanups.push(() => ledger.close());
  seed(ledger);
  const runs = createApifyRuns({
    authority: {} as never,
    consent: {} as never,
    ledger: () => ledger,
    policy: () => ({
      valid: true,
      enabled: true,
      limits: null,
      budgets: { turn_usd: 4, session_usd: 8, day_usd: 12 },
    }),
    brain_id: BRAIN,
    now: () => NOW,
  });
  const authority = {
    status: async () => ({
      state: "configured",
      reason: null,
      account: { id: "IthacaHousehold01", username: "penelope" },
      pending_account: null,
      checked_at: new Date(NOW).toISOString(),
    }),
  } as unknown as ApifyAuthority;
  const http = new Hono<AppEnv>();
  http.use("*", async (c, next) => {
    const id = c.req.header("x-odysseus-principal");
    const principal = id ? resolvePrincipal(f.db, id) : null;
    if (principal) c.set("principal", principal);
    await next();
  });
  http.route(
    "/api",
    createApifyRoutes({
      authority,
      authorized: (id) => {
        const principal = resolvePrincipal(f.db, id);
        return (
          !!principal &&
          ["owner", "ambient"].includes(principal.kind) &&
          isUsablePrincipal(principal, Date.now())
        );
      },
      owns: (sessionId, principalId) => mayActOnSession(f.host, sessionId, principalId),
      brainPath,
      spend: { ledgerPath, ledger: () => ledger, runs, brain_id: BRAIN, now: () => NOW },
      now: () => NOW,
    }),
  );
  return (principal: Principal, path: string) =>
    http.request(`/api${path}`, { headers: { "x-odysseus-principal": principal.id } });
}

type SpendRead = {
  spend: {
    turn: { liability_usd: number; runs: number } | null;
    unresolved: { session_id: string; turn_id: string }[];
  };
};

test("another account's turn spend in GET /api/apify reads as an unknown session's, and the caller's own still reads", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  const get = apify(f);

  for (const [label, caller, chat, turn] of [
    ["PENELOPE", f.penelope, SESSION, "voyage-turn"],
    ["HOME", f.home, LOOM, "loom-turn"],
  ] as const) {
    const unknown = await said(await get(caller, `/apify?session=${UNKNOWN}&turn=${turn}`));
    expect(unknown.status, `${label}_UNKNOWN_SPEND_STATUS`).toBe(200);
    const read = JSON.parse(unknown.body) as SpendRead;
    expect(read.spend.turn, `${label}_UNKNOWN_TURN_HAS_NO_SPEND`).toMatchObject({
      liability_usd: 0,
      runs: 0,
    });
    expect(read.spend.unresolved, `${label}_UNKNOWN_TURN_HAS_NO_RUNS`).toEqual([]);
    expect(
      await said(await get(caller, `/apify?session=${chat}&turn=${turn}`)),
      `${label}_FOREIGN_SPEND_ANSWERED_AS_UNKNOWN`,
    ).toEqual(unknown);
  }

  for (const [label, caller, chat, turn, liability] of [
    ["PENELOPE", f.penelope, LOOM, "loom-turn", 0.5],
    ["HOME", f.home, SESSION, "voyage-turn", 1.25],
    ["SHIP", f.ship, SESSION, "voyage-turn", 1.25],
  ] as const) {
    const own = (await (
      await get(caller, `/apify?session=${chat}&turn=${turn}`)
    ).json()) as SpendRead;
    expect(own.spend.turn, `${label}_READS_OWN_TURN_SPEND`).toMatchObject({
      liability_usd: liability,
      runs: 1,
    });
    expect(
      own.spend.unresolved.map((run) => [run.session_id, run.turn_id]),
      `${label}_READS_OWN_TURN_RUNS`,
    ).toEqual([[chat, turn]]);
  }

  // The human-owner gate stays: a delegated agent reads no Apify state at all.
  expect(
    (await get(f.mentor, `/apify?session=${HALL}&turn=hall-turn`)).status,
    "MENTOR_STILL_REFUSED",
  ).toBe(403);
});

/** What `GET /api/apify` lists as unresolved: each run's chat and turn, in list order. */
async function unresolved(response: Response): Promise<string[][]> {
  expect(response.status, "SPEND_READ_STATUS").toBe(200);
  return ((await response.json()) as SpendRead).spend.unresolved.map((run) => [
    run.session_id,
    run.turn_id,
  ]);
}

/**
 * Without `?session=&turn=`, the unresolved runs are those of chats the caller may act on (#5951), by the rule the
 * turn scope asks (`mayActOnSession`). The brain-wide figures describe one shared budget and stay whole.
 */
test("GET /api/apify lists only the unresolved runs of chats the caller may act on, and the brain-wide figures stay whole", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  const get = apify(f, (ledger) => {
    ledger.reserve(reservation(HALL, "hall-turn", "d0", 250_000), WIDE, NOW - 2, 32);
    ledger.reserve(reservation(SESSION, "voyage-turn", "d1", 1_250_000), WIDE, NOW - 1, 32);
    ledger.reserve(reservation(LOOM, "loom-turn", "d2", 500_000), WIDE, NOW, 32);
  });

  expect(
    await unresolved(await get(f.penelope, "/apify")),
    "PROXY_USER_LISTS_ONLY_OWN_ACCOUNT_RUNS",
  ).toEqual([[LOOM, "loom-turn"]]);
  for (const [label, login] of [
    ["SHIP", f.ship],
    ["HOME", f.home],
  ] as const)
    expect(
      await unresolved(await get(login, "/apify")),
      `${label}_LISTS_ONLY_OWN_ACCOUNT_RUNS`,
    ).toEqual([[SESSION, "voyage-turn"]]);

  const figures = async (caller: Principal) => {
    const { spend } = (await (await get(caller, "/apify")).json()) as {
      spend: Record<string, unknown>;
    };
    return { coverage: spend.coverage, day: spend.day, brain_day: spend.brain_day };
  };
  const whole = await figures(f.home);
  expect(whole.brain_day, "BRAIN_DAY_COUNTS_EVERY_RUN").toMatchObject({ runs: 3 });
  expect(await figures(f.penelope), "PROXY_USER_READS_THE_WHOLE_BUDGET").toEqual(whole);
});

test("the caller's own unresolved runs are listed behind more than 50 of another account's", async () => {
  const f = await ownershipFixture(cleanups);
  seedChats(f);
  const many = {
    ...WIDE,
    session_micro: 1e9,
    day_micro: 1e9,
    brain_day_micro: 1e9,
    max_concurrent_runs: 100,
  };
  const get = apify(f, (ledger) => {
    // Mentor's chat started 60 runs before Odysseus's and Penelope's.
    for (let n = 0; n < 60; n++)
      ledger.reserve(
        reservation(HALL, `hall-gale-${n}`, `gale-${n}`, 100_000),
        many,
        NOW - 1_000 + n,
        32,
      );
    ledger.reserve(reservation(SESSION, "voyage-turn", "d1", 1_250_000), many, NOW - 1, 32);
    ledger.reserve(reservation(LOOM, "loom-turn", "d2", 500_000), many, NOW, 32);
  });

  expect(
    await unresolved(await get(f.penelope, "/apify")),
    "PROXY_USER_OWN_RUN_LISTED_BEHIND_60_FOREIGN",
  ).toEqual([[LOOM, "loom-turn"]]);
  expect(
    await unresolved(await get(f.home, "/apify")),
    "SECOND_LOGIN_OWN_RUN_LISTED_BEHIND_60_FOREIGN",
  ).toEqual([[SESSION, "voyage-turn"]]);
});

/**
 * Through `createApp` itself, in password mode: the composition root hands `mayActOnSession`, the host's owner rule
 * and the Activity reader to the governance routes, so Mentor's agent login reads only its own chat's events and its
 * own turn's roadblock, while Odysseus's second login reads the voyage's and the host's.
 */
test("createApp answers governance reads by the caller's account", async () => {
  const SECRET = "governance-account-reads-secret-0123456789";
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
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
  seedServingDb(t.app.db, (db) => {
    for (const [id, owner] of [
      [SESSION, ship!],
      [HALL, mentor],
    ] as const) {
      db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,?,1,2,'fixture')",
        [id, `The ${id.replaceAll("-", " ")}`],
      );
      db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [id, owner.id, principalAccount(db, owner.id)],
      );
    }
    for (const [sessionId, turnId] of [
      [null, "harbour-1"],
      [SESSION, "voyage-1"],
      [HALL, "hall-1"],
    ] as const)
      recordGovernanceEvent(db, {
        kind: "strict_fallback",
        payload: { path: ".claude/settings.json", reason: "symlink" },
        sessionId,
        turnId,
        actor: "interactive",
        model: null,
        profile: "strict",
      });
    const store = createActivityStore(db, { writer: "ithaca-seed" });
    for (const [runId, principal, signature] of [
      ["ship-voyage", ship!, "odysseus:the bow will not string"],
      ["mentor-counsel", mentor, "mentor:counsel unheeded"],
      [null, null, "harbour:the writer gate stuck"],
    ] as const) {
      if (runId && principal) {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "invoke_agent",
          kind: "turn",
          origin: "session",
          sessionId: `${runId}-session`,
          principalId: principal.id,
        });
        store.endSpan(`${runId}:root`, { outcome: "error", reason: "the turn stalled" });
        store.rollupRun(runId);
      }
      recordGovernanceEvent(db, {
        kind: "roadblock",
        payload: roadblock(signature),
        sessionId: null,
        turnId: runId,
        actor: "interactive",
        model: null,
        profile: null,
      });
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
  const signatures = async (principalId: string) =>
    counted(
      await (
        await get(principalId, "/governance/roadblocks?hoursBack=2160&remedy=all&limit=100")
      ).json(),
    ).signatures;

  // The roadblock episodes are events of no chat as well: host material.
  const events = "/governance/events?kind=strict_fallback";
  expect(await turns(await get(mentor.id, events)), "APP_MENTOR_READS_ONLY_OWN_EVENTS").toEqual([
    "hall-1",
  ]);
  expect(
    await said(await get(mentor.id, `/governance/events?session=${SESSION}`)),
    "APP_FOREIGN_SESSION_ANSWERED_AS_UNKNOWN",
  ).toEqual(await said(await get(mentor.id, `/governance/events?session=${UNKNOWN}`)));
  expect(
    await turns(await get(home!.id, events)),
    "APP_HOME_READS_ITS_ACCOUNT_AND_HOST_MATERIAL",
  ).toEqual(["harbour-1", "voyage-1"]);
  expect(
    await turns(await get(mentor.id, "/governance/events?kind=roadblock")),
    "APP_MENTOR_READS_NO_EPISODE_OF_NO_CHAT",
  ).toEqual([]);
  expect(await signatures(mentor.id), "APP_MENTOR_COUNTS_ONLY_OWN_EPISODES").toEqual([
    "mentor:counsel unheeded",
  ]);
  expect(await signatures(home!.id), "APP_HOME_COUNTS_ITS_ACCOUNT_AND_HOST_MATERIAL").toEqual([
    "harbour:the writer gate stuck",
    "odysseus:the bow will not string",
  ]);

  // The composition root hands the governance routes a log: a check they cannot make is recorded there.
  const audience = spyOn(t.app.wsHost, "audience").mockImplementation(() => () => {
    throw new RangeError("the account rows are unreadable");
  });
  try {
    expect(
      await signatures(home!.id),
      "APP_UNREADABLE_AUDIENCE_HIDES_ONLY_PLACED_EPISODES",
    ).toEqual(["harbour:the writer gate stuck"]);
  } finally {
    audience.mockRestore();
  }
  expect(
    t.observability.logs
      .find({ scope: "governance", severity: "WARN" })
      .map((log) => log.attributes),
    "APP_UNREADABLE_AUDIENCE_RECORDED",
  ).toEqual([{ "governance.check": "run_audience", "error.class": "RangeError" }]);
});

/**
 * Through `createApp` in proxy auth mode, where every signed-in user is a human owner and its own account: the
 * composition root hands `mayActOnSession` to the Apify routes, so Penelope reads the spend of a turn in Odysseus's
 * chat as an unknown session's, while Odysseus reads it. The host's ledger is a real file holding one run of it.
 */
test("createApp answers another account's turn spend as an unknown session's under proxy auth", async () => {
  const t = await httpContractApp({
    env: { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" },
  });
  cleanups.push(() => t.close());
  const get = (user: string, path: string) =>
    t.fetch(`/api${path}`, { headers: { "x-forwarded-user": user } });
  // Each user's first request stores its principal.
  for (const user of ["odysseus", "penelope"])
    expect((await get(user, "/apify")).status, "APP_PROXY_USER_READS_APIFY").toBe(200);
  const odysseus = ambientPrincipalId("proxy", "odysseus");
  seedServingDb(t.app.db, (db) => {
    db.run(
      "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'The ithaca voyage',1,2,'fixture')",
      [SESSION],
    );
    db.run(
      "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
      [SESSION, odysseus, principalAccount(db, odysseus)],
    );
  });
  const ledger = openApifyLedger(apifyLedgerPath(join(t.root, "ui.db")));
  cleanups.push(() => ledger.close());
  const now = Date.now();
  ledger.reserve(
    {
      ...reservation(SESSION, "voyage-turn", "d1", 1_250_000),
      brain_id: apifyBrainId(t.brainPath),
      deadline_at: now + 3_600_000,
    },
    WIDE,
    now,
    32,
  );

  // Both reads at one instant: the read says when it observed the ledger.
  const clock = Object.getOwnPropertyDescriptor(Date, "now")!;
  Object.defineProperty(Date, "now", { ...clock, value: () => now });
  let unknown, foreign;
  try {
    unknown = await said(await get("penelope", `/apify?session=${UNKNOWN}&turn=voyage-turn`));
    foreign = await said(await get("penelope", `/apify?session=${SESSION}&turn=voyage-turn`));
  } finally {
    Object.defineProperty(Date, "now", clock);
  }
  expect(unknown.status, "APP_UNKNOWN_SPEND_STATUS").toBe(200);
  expect(
    (JSON.parse(unknown.body) as SpendRead).spend.turn,
    "APP_UNKNOWN_TURN_HAS_NO_SPEND",
  ).toMatchObject({ liability_usd: 0, runs: 0 });
  expect(foreign, "APP_FOREIGN_SPEND_ANSWERED_AS_UNKNOWN").toEqual(unknown);
  const own = (await (
    await get("odysseus", `/apify?session=${SESSION}&turn=voyage-turn`)
  ).json()) as SpendRead;
  expect(own.spend.turn, "APP_OWNER_READS_TURN_SPEND").toMatchObject({
    liability_usd: 1.25,
    runs: 1,
  });

  // Without a turn, the unresolved runs are the caller's account's only (#5951).
  expect(
    await unresolved(await get("penelope", "/apify")),
    "APP_PROXY_USER_LISTS_NO_FOREIGN_RUN",
  ).toEqual([]);
  expect(await unresolved(await get("odysseus", "/apify")), "APP_OWNER_LISTS_ITS_RUN").toEqual([
    [SESSION, "voyage-turn"],
  ]);
});

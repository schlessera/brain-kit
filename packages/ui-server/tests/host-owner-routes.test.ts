/**
 * The owner-only routes #5933 left behind `requireOwner()`, `GET /api/activity/turn-timings/summary` and
 * `POST /api/status/safety-recording/recover`, and the `safetyRecording` field of `GET /api/status` that shows what the
 * recovery clears, follow the host's owner rule (#5945): the rule the Google tools and the Activity aggregates use
 * (`googlePrincipalKind(…) === "owner"`, `packages/ui-server/src/google/authority.ts`, wired as `googleOwner` in
 * `createApp`). That is an owner login in every auth mode and the operator under `none` and `tailscale`, never a proxy
 * user or a delegated agent. Everyone else is answered exactly as `requireOwner()` answers.
 *
 * Odysseus signs in at Ithaca (an owner login), Penelope reaches the host as a proxy user and Mentor as a delegated
 * agent. The routes run with the request's principal set as the auth guard sets it; the last tests go through
 * `createApp`, so the wiring that hands the rule to both mounts is proven too.
 */
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { generateSignedCookie } from "hono/cookie";

import type { HostOwner } from "../src/activity/audience";
import { createActivityStore } from "../src/activity/store";
import type { AppEnv } from "../src/app-env";
import { createUiDb } from "../src/db/client";
import { getSetting } from "../src/db/settings";
import { createPrincipal, resolveAmbientPrincipal, type Principal } from "../src/db/principals";
import type { SafetyRecordingStatus, SafetyRecovery } from "../src/governance/safety-store";
import type { AuthMode } from "../src/middleware/auth";
import { requireOwner } from "../src/middleware/require-owner";
import { createRecordingLoggerProvider } from "../src/observability";
import { createActivityRoutes } from "../src/routes/activity";
import { createStatusRoutes } from "../src/routes/health";
import { hostOwnerRule } from "./helpers/activity-viewer";
import { httpContractApp } from "./helpers/http-contract-app";
import { seedServingDb } from "./helpers/serving-seed.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TIMINGS = "/api/activity/turn-timings/summary?limit=2";
const RECOVER = "/api/status/safety-recording/recover";
/** The order puts the operator's modes first, the ones whose answer #5945 changes. */
const MODES = ["none", "tailscale", "proxy", "password"] as const satisfies readonly AuthMode[];

/** A latched brain-wide recorder, as the owner reads it. */
const LATCHED: SafetyRecordingStatus = {
  latched: true,
  since: 7,
  reason: "recording_failed",
  cause: null,
  retained: false,
  lastRecovery: null,
};

/** A connected Google account, as the owner reads it. */
const GOOGLE = { state: "available", reason: null, revocation: null, disconnect: null } as const;

/** The host-wide aggregates (#5933), each by its method and path. */
const AGGREGATES = [
  ["GET", "/api/activity/stats"],
  ["GET", "/api/activity/inbox"],
  ["POST", "/api/activity/inbox/ack-all"],
  ["POST", "/api/activity/inbox/1/ack"],
  ["POST", "/api/activity/digest/generate"],
  ["GET", "/api/activity/digest"],
  ["POST", "/api/activity/digest/dismiss"],
] as const;

const recover = (): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: "{}",
});

/**
 * One host under `authMode` with both routers as `createApp` mounts them. Its owner is the principal the host's owner
 * rule admits; `wrap` lets a test stand between the routes and that rule.
 */
function fixture(authMode: AuthMode, wrap: (rule: HostOwner) => HostOwner = (rule) => rule) {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const hostOwner = wrap(hostOwnerRule(db, authMode));
  const odysseus = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus at Ithaca",
    ttlSeconds: 3600,
  });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: odysseus.id,
    ttlSeconds: 3600,
  });
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const store = createActivityStore(db, { writer: "server-test" });
  const logs = createRecordingLoggerProvider();
  const log = logs.getLogger("auth");
  const recovered: string[] = [];
  const as = (principal: Principal) =>
    new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", principal);
        await next();
      })
      .route("/api", createActivityRoutes({ db, store, hostOwner, log }))
      .route(
        "/api",
        createStatusRoutes({
          sourceCommit: "dev",
          getCronStatus: () => [],
          isTurnActive: () => false,
          getSafetyRecording: () => LATCHED,
          recoverSafetyRecording: (actor): SafetyRecovery => {
            recovered.push(actor);
            return { recovered: true, trigger: "owner", actor, at: 8, gapped: 0, cause: null };
          },
          getGoogle: async () => GOOGLE,
          hostOwner,
          log,
        }),
      );
  return { db, odysseus, mentor, penelope, logs, recovered, as };
}

/** The operator under `mode`, as the auth guard resolves it. */
function operatorOf(f: ReturnType<typeof fixture>, mode: "none" | "tailscale"): Principal {
  return mode === "none"
    ? resolveAmbientPrincipal(f.db, "none", "No authentication", "No authentication")
    : resolveAmbientPrincipal(f.db, "tailscale", "100.101.102.103", "100.101.102.103");
}

/** Whom the host under `mode` admits as its owner, and whom it refuses, each with a label for its assertions. */
function cast(f: ReturnType<typeof fixture>, mode: (typeof MODES)[number]) {
  const refused: [string, Principal][] = [["DELEGATED_AGENT", f.mentor]];
  switch (mode) {
    case "none":
    case "tailscale":
      return { admitted: [["OPERATOR", operatorOf(f, mode)]] as [string, Principal][], refused };
    case "proxy":
      return {
        admitted: [["OWNER_LOGIN", f.odysseus]] as [string, Principal][],
        refused: [["PROXY_USER", f.penelope] as [string, Principal], ...refused],
      };
    case "password":
      return { admitted: [["OWNER_LOGIN", f.odysseus]] as [string, Principal][], refused };
  }
}

/** Everything an answer says: its status, its headers and its body. */
async function said(response: Response) {
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  };
}

/** What `requireOwner()` answers `principal`'s request to `method`. */
async function requireOwnerAnswer(principal: Principal, method: "GET" | "POST") {
  const gate = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", principal);
      await next();
    })
    .on(method, "/gate", requireOwner(), (c) => c.text("admitted"));
  return said(await gate.request("/gate", { method }));
}

test("GET /api/activity/turn-timings/summary admits the operator under none and tailscale and an owner login, and answers a proxy user and a delegated agent as requireOwner() does", async () => {
  for (const mode of MODES) {
    const f = fixture(mode);
    const { admitted, refused } = cast(f, mode);
    const MODE = mode.toUpperCase();
    for (const [who, principal] of admitted) {
      const response = await f.as(principal).request(TIMINGS);
      expect(response.status, `${MODE}_${who}_READS_TURN_TIMINGS`).toBe(200);
      expect(await response.json(), `${MODE}_${who}_TURN_TIMINGS_BODY`).toEqual({
        limit: 2,
        groups: [],
      });
    }
    for (const [who, principal] of refused) {
      const answer = await said(await f.as(principal).request(TIMINGS));
      expect(answer, `${MODE}_${who}_TURN_TIMINGS_ANSWERED_AS_REQUIRE_OWNER`).toEqual(
        await requireOwnerAnswer(principal, "GET"),
      );
      expect(JSON.parse(answer.body), `${MODE}_${who}_TURN_TIMINGS_403_BODY`).toEqual({
        error: "Owner access required",
      });
      expect(answer.status, `${MODE}_${who}_TURN_TIMINGS_403`).toBe(403);
    }
  }
});

test("POST /api/status/safety-recording/recover lets the operator under none and tailscale and an owner login recover, and answers a proxy user and a delegated agent as requireOwner() does without running it", async () => {
  for (const mode of MODES) {
    const f = fixture(mode);
    const { admitted, refused } = cast(f, mode);
    const MODE = mode.toUpperCase();
    for (const [who, principal] of admitted) {
      const response = await f.as(principal).request(RECOVER, recover());
      expect(response.status, `${MODE}_${who}_RECOVERS_SAFETY_RECORDING`).toBe(200);
      expect(await response.json(), `${MODE}_${who}_RECOVERY_BODY`).toEqual({
        recovery: {
          recovered: true,
          trigger: "owner",
          actor: principal.id,
          at: 8,
          gapped: 0,
          cause: null,
        },
        safetyRecording: LATCHED,
      });
      expect(f.recovered.at(-1), `${MODE}_${who}_RECOVERY_ACTOR`).toBe(principal.id);
    }
    const ran = f.recovered.length;
    for (const [who, principal] of refused) {
      const answer = await said(await f.as(principal).request(RECOVER, recover()));
      expect(answer, `${MODE}_${who}_RECOVERY_ANSWERED_AS_REQUIRE_OWNER`).toEqual(
        await requireOwnerAnswer(principal, "POST"),
      );
      expect(JSON.parse(answer.body), `${MODE}_${who}_RECOVERY_403_BODY`).toEqual({
        error: "Owner access required",
      });
      expect(answer.status, `${MODE}_${who}_RECOVERY_403`).toBe(403);
    }
    expect(f.recovered.length, `${MODE}_REFUSED_RECOVERY_NEVER_RAN`).toBe(ran);
  }
});

test("GET /api/status carries safetyRecording for the operator under none and tailscale and an owner login, and omits it for a proxy user and a delegated agent", async () => {
  for (const mode of MODES) {
    const f = fixture(mode);
    const { admitted, refused } = cast(f, mode);
    const MODE = mode.toUpperCase();
    for (const [who, principal] of admitted) {
      const status = await (await f.as(principal).request("/api/status")).json();
      expect(status.safetyRecording, `${MODE}_${who}_SEES_SAFETY_RECORDING`).toEqual(LATCHED);
    }
    for (const [who, principal] of refused) {
      const response = await f.as(principal).request("/api/status");
      expect(response.status, `${MODE}_${who}_STATUS_ANSWERS`).toBe(200);
      const status = await response.json();
      expect(status.activeSession, `${MODE}_${who}_STATUS_BODY`).toBe(false);
      expect("safetyRecording" in status, `${MODE}_${who}_SAFETY_RECORDING_OMITTED`).toBe(false);
    }
  }
});

test("an owner rule that cannot be read refuses that request alone as requireOwner() does, logs only the error's class, and admits the owner again once it reads", async () => {
  let unreadable = true;
  const f = fixture("password", (rule) => (principal) => {
    if (unreadable)
      throw Object.assign(new Error("database disk image is malformed at the suitors' ledger"), {
        name: "SQLiteError",
      });
    return rule(principal);
  });
  const owner = f.as(f.odysseus);

  const timings = await said(await owner.request(TIMINGS));
  expect(timings, "UNREADABLE_RULE_TURN_TIMINGS_ANSWERED_AS_REQUIRE_OWNER").toEqual(
    await requireOwnerAnswer(f.mentor, "GET"),
  );
  const recovery = await said(await owner.request(RECOVER, recover()));
  expect(recovery, "UNREADABLE_RULE_RECOVERY_ANSWERED_AS_REQUIRE_OWNER").toEqual(
    await requireOwnerAnswer(f.mentor, "POST"),
  );
  expect(f.recovered, "UNREADABLE_RULE_RECOVERY_NEVER_RAN").toEqual([]);
  const statusResponse = await owner.request("/api/status");
  expect(statusResponse.status, "UNREADABLE_RULE_STATUS_STILL_ANSWERS").toBe(200);
  const status = await statusResponse.json();
  expect(status.activeSession, "UNREADABLE_RULE_STATUS_KEEPS_ITS_OTHER_FIELDS").toBe(false);
  expect("safetyRecording" in status, "UNREADABLE_RULE_SAFETY_RECORDING_OMITTED").toBe(false);

  const records = f.logs.records();
  expect(
    records.map((r) => [r.severity, r.attributes["error.class"]]),
    "UNREADABLE_RULE_LOGGED_BY_CLASS",
  ).toEqual([
    ["WARN", "SQLiteError"],
    ["WARN", "SQLiteError"],
    ["WARN", "SQLiteError"],
  ]);
  expect(JSON.stringify(records), "UNREADABLE_RULE_LOG_CARRIES_NO_ERROR_TEXT").not.toContain(
    "suitors",
  );

  unreadable = false;
  expect((await owner.request(TIMINGS)).status, "READABLE_RULE_TURN_TIMINGS_ADMITTED").toBe(200);
  expect((await owner.request(RECOVER, recover())).status, "READABLE_RULE_RECOVERY_ADMITTED").toBe(
    200,
  );
  expect(
    (await (await owner.request("/api/status")).json()).safetyRecording,
    "READABLE_RULE_SAFETY_RECORDING_SHOWN",
  ).toEqual(LATCHED);
  expect(f.logs.records().length, "READABLE_RULE_LOGS_NOTHING").toBe(3);
});

test("an owner rule that cannot be read refuses each Activity aggregate as requireOwner() does, changes nothing, and logs only the error's class (#5972)", async () => {
  let unreadable = false;
  const f = fixture("password", (rule) => (principal) => {
    if (unreadable)
      throw Object.assign(new Error("disk I/O error at the suitors' ledger"), {
        name: "SQLiteError",
      });
    return rule(principal);
  });
  const owner = f.as(f.odysseus);
  const generated = await owner.request("/api/activity/digest/generate", { method: "POST" });
  expect(generated.status, "READABLE_RULE_DIGEST_GENERATED").toBe(200);
  const { digest } = await generated.json();

  unreadable = true;
  for (const [method, path] of AGGREGATES) {
    const before = f.logs.records().length;
    expect(
      await said(await owner.request(path, { method })),
      `UNREADABLE_RULE_${method}_${path}_ANSWERED_AS_REQUIRE_OWNER`,
    ).toEqual(await requireOwnerAnswer(f.mentor, method));
    expect(
      f.logs
        .records()
        .slice(before)
        .map((r) => [r.severity, r.attributes["error.class"], r.attributes["url.path"]]),
      `UNREADABLE_RULE_${method}_${path}_LOGGED_BY_CLASS`,
    ).toEqual([["WARN", "SQLiteError", path]]);
  }
  expect(JSON.stringify(f.logs.records()), "UNREADABLE_RULE_NO_ERROR_TEXT").not.toContain("ledger");
  expect(
    getSetting(f.db, "activity.lastVisitAt", null),
    "UNREADABLE_RULE_RECORDS_NO_VISIT",
  ).toBeNull();

  unreadable = false;
  expect(
    await (await owner.request("/api/activity/digest")).json(),
    "UNREADABLE_RULE_DISMISSED_NOTHING",
  ).toEqual({ digest, dismissedAt: 0 });
});

test("GET /api/status asks for google for the host's owner only, and an owner rule that cannot be read omits it with one WARN by class (#5972)", async () => {
  let unreadable = false;
  const f = fixture("password", (rule) => (principal) => {
    if (unreadable)
      throw Object.assign(new Error("disk I/O error at the suitors' ledger"), {
        name: "SQLiteError",
      });
    return rule(principal);
  });
  const read = async (principal: Principal) =>
    (await f.as(principal).request("/api/status")).json();
  const readable = await read(f.odysseus);
  expect(readable.google, "OWNER_SEES_GOOGLE").toEqual(GOOGLE);
  expect("google" in (await read(f.mentor)), "DELEGATED_AGENT_GOOGLE_OMITTED").toBe(false);
  expect(f.logs.records(), "READABLE_RULE_LOGS_NOTHING").toEqual([]);

  unreadable = true;
  const answer = await read(f.odysseus);
  const { google: _google, safetyRecording: _recording, ...rest } = readable;
  expect(answer, "UNREADABLE_RULE_KEEPS_THE_REST_OF_STATUS").toEqual({
    ...rest,
    uptime: expect.any(Number),
  });
  expect(
    f.logs.records().map((r) => [r.severity, r.attributes["error.class"]]),
    "UNREADABLE_RULE_STATUS_LOGGED_ONCE_BY_CLASS",
  ).toEqual([["WARN", "SQLiteError"]]);
  expect(JSON.stringify(f.logs.records()), "UNREADABLE_RULE_STATUS_NO_ERROR_TEXT").not.toContain(
    "ledger",
  );
});

test("an owner rule only the google field of GET /api/status asks for is logged by class when it cannot be read (#5972)", async () => {
  const f = fixture("password");
  const hostOwner: HostOwner = () => {
    throw Object.assign(new Error("disk I/O error at the suitors' ledger"), {
      name: "SQLiteError",
    });
  };
  // No recorder: no other field's check logs the failure for it.
  const routes = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", f.odysseus);
      await next();
    })
    .route(
      "/api",
      createStatusRoutes({
        sourceCommit: "dev",
        getCronStatus: () => [],
        isTurnActive: () => false,
        getGoogle: async () => GOOGLE,
        hostOwner,
        log: f.logs.getLogger("auth"),
      }),
    );
  const response = await routes.request("/api/status");
  expect(response.status, "UNREADABLE_RULE_GOOGLE_ONLY_STATUS_ANSWERS").toBe(200);
  const status = await response.json();
  expect(status.activeSession, "UNREADABLE_RULE_GOOGLE_ONLY_STATUS_BODY").toBe(false);
  expect("google" in status, "UNREADABLE_RULE_GOOGLE_ONLY_OMITTED").toBe(false);
  expect(
    f.logs.records().map((r) => [r.severity, r.attributes["error.class"]]),
    "UNREADABLE_RULE_GOOGLE_ONLY_LOGGED_BY_CLASS",
  ).toEqual([["WARN", "SQLiteError"]]);
  expect(JSON.stringify(f.logs.records()), "UNREADABLE_RULE_GOOGLE_ONLY_NO_TEXT").not.toContain(
    "ledger",
  );
});

test("GET /api/status omits google when the owner rule stops naming the caller, or cannot be read, while the answer waits (#5972)", async () => {
  const f = fixture("password");
  const logs = createRecordingLoggerProvider();
  const LOSSES = {
    kept: () => true,
    lost: () => false,
    unreadable: () => {
      throw Object.assign(new Error("disk I/O error at the suitors' ledger"), {
        name: "SQLiteError",
      });
    },
  } satisfies Record<string, () => boolean>;
  for (const wait of ["getContentRenderers", "getGoogle"] as const)
    for (const [change, rule] of Object.entries(LOSSES)) {
      logs.clear();
      let hostOwner: HostOwner = () => true;
      const during = (name: typeof wait) => {
        if (name === wait) hostOwner = rule;
      };
      const routes = new Hono<AppEnv>()
        .use("*", async (c, next) => {
          c.set("principal", f.odysseus);
          await next();
        })
        .route(
          "/api",
          createStatusRoutes({
            sourceCommit: "dev",
            getCronStatus: () => [],
            isTurnActive: () => false,
            getContentRenderers: async () => {
              await Promise.resolve();
              during("getContentRenderers");
              return undefined as never;
            },
            getGoogle: async () => {
              await Promise.resolve();
              during("getGoogle");
              return GOOGLE;
            },
            hostOwner: (principal) => hostOwner(principal),
            log: logs.getLogger("auth"),
          }),
        );
      const response = await routes.request("/api/status");
      const status = await response.json();
      expect(
        [response.status, status.activeSession, status.google],
        `STATUS_GOOGLE_${change}_DURING_${wait}`,
      ).toEqual([200, false, change === "kept" ? GOOGLE : undefined]);
      expect(
        logs.records().map((r) => [r.severity, r.attributes["error.class"]]),
        `STATUS_GOOGLE_${change}_DURING_${wait}_LOGGED`,
      ).toEqual(change === "unreadable" ? [["WARN", "SQLiteError"]] : []);
    }
});

test("GET /api/status answers everyone with the capability report for its own caller, whatever the owner rule makes of google (#3135, #5972)", async () => {
  const f = fixture("password");
  const unreadable = (): boolean => {
    throw Object.assign(new Error("disk I/O error at the suitors' ledger"), {
      name: "SQLiteError",
    });
  };
  const rule = hostOwnerRule(f.db, "password");
  /** The caller, the owner rule as the request arrives, and what it becomes while Google is read. */
  const CASES: [string, Principal, HostOwner, HostOwner, { google: boolean; read: number }][] = [
    ["OWNER", f.odysseus, rule, rule, { google: true, read: 1 }],
    ["NONOWNER", f.mentor, rule, rule, { google: false, read: 0 }],
    ["LOST_ACCESS", f.odysseus, rule, () => false, { google: false, read: 1 }],
    ["UNREADABLE_AFTER", f.odysseus, rule, unreadable, { google: false, read: 1 }],
    ["UNREADABLE_BEFORE", f.odysseus, unreadable, rule, { google: false, read: 0 }],
  ];
  for (const [name, principal, before, after, expected] of CASES) {
    let hostOwner = before;
    let read = 0;
    const asked: (string | undefined)[] = [];
    const routes = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", principal);
        await next();
      })
      .route(
        "/api",
        createStatusRoutes({
          sourceCommit: "dev",
          getCronStatus: () => [],
          isTurnActive: () => false,
          getCapabilityReport: (caller) => {
            asked.push(caller?.id);
            return {
              mode: "local_trusted",
              modeReason: caller?.label ?? "nobody",
              generation: 1,
              identity: { app: "ithaca", brain: "ithaca", account: "one", authEpoch: "1" },
              limited: { active: false, capabilityIds: [], asOf: null },
              capabilities: [],
              limits: [],
            };
          },
          getGoogle: async () => {
            read++;
            await Promise.resolve();
            hostOwner = after;
            return GOOGLE;
          },
          hostOwner: (caller) => hostOwner(caller),
          log: f.logs.getLogger("auth"),
        }),
      );
    const response = await routes.request("/api/status");
    const status = await response.json();
    expect(response.status, `${name}_STATUS_ANSWERS`).toBe(200);
    expect(status.google, `${name}_GOOGLE`).toEqual(expected.google ? GOOGLE : undefined);
    expect(read, `${name}_GOOGLE_READS`).toBe(expected.read);
    expect(status.capabilityReport, `${name}_CAPABILITY_REPORT`).toMatchObject({
      mode: "local_trusted",
      modeReason: principal.label,
    });
    expect(asked, `${name}_REPORT_ASKED_FOR_ITS_CALLER`).toEqual([principal.id]);
  }
});

test("a status router built without the host's owner rule has no owner: an owner login neither sees the recorder nor recovers it", async () => {
  const f = fixture("password");
  const recovered: string[] = [];
  const routes = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", f.odysseus);
      await next();
    })
    .route(
      "/api",
      createStatusRoutes({
        sourceCommit: "dev",
        getCronStatus: () => [],
        isTurnActive: () => false,
        getSafetyRecording: () => LATCHED,
        recoverSafetyRecording: (actor): SafetyRecovery => {
          recovered.push(actor);
          return { recovered: true, trigger: "owner", actor, at: 8, gapped: 0, cause: null };
        },
      }),
    );
  const status = await (await routes.request("/api/status")).json();
  expect("safetyRecording" in status, "NO_RULE_SAFETY_RECORDING_OMITTED").toBe(false);
  expect(
    await said(await routes.request(RECOVER, recover())),
    "NO_RULE_RECOVERY_ANSWERED_AS_REQUIRE_OWNER",
  ).toEqual(await requireOwnerAnswer(f.mentor, "POST"));
  expect(recovered, "NO_RULE_RECOVERY_NEVER_RAN").toEqual([]);
});

/** Through `createApp` in its default `none` mode: an un-cookied request is the operator, and both mounts admit it. */
test("createApp under the none auth mode lets the operator read turn timings, see the safety recorder and recover it", async () => {
  const t = await httpContractApp({ env: { BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1" } });
  cleanups.push(() => t.close());
  const headers = { origin: "http://localhost", host: "localhost" };
  const timings = await t.fetch(TIMINGS, { headers });
  expect(timings.status, "APP_OPERATOR_READS_TURN_TIMINGS").toBe(200);
  expect(await timings.json()).toEqual({ limit: 2, groups: [] });
  const status = await (await t.fetch("/api/status", { headers })).json();
  expect(status.safetyRecording, "APP_OPERATOR_SEES_SAFETY_RECORDING").toMatchObject({
    latched: false,
  });
  const recovery = await t.fetch(RECOVER, {
    ...recover(),
    headers: { ...headers, "content-type": "application/json" },
  });
  expect(recovery.status, "APP_OPERATOR_RECOVERS_SAFETY_RECORDING").toBe(200);
  const { recovery: recorded } = await recovery.json();
  expect(recorded, "APP_OPERATOR_RECOVERY_RAN").toMatchObject({ trigger: "owner" });
  expect(
    t.app.db.query("SELECT kind FROM principals WHERE id = ?").get(recorded.actor),
    "APP_OPERATOR_IS_THE_RECOVERY_ACTOR",
  ).toEqual({ kind: "ambient" });
});

/** Through `createApp` in `password` mode: an owner login keeps all three, and a delegated agent gets none. */
test("createApp under the password auth mode keeps an owner login's turn timings, recorder and recovery, and refuses a delegated agent", async () => {
  const SECRET = "host-owner-routes-secret-0123456789abcdef";
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => t.close());
  const odysseus = seedServingDb(t.app.db, (db) =>
    createPrincipal(db, { authMethod: "password", label: "Odysseus at Ithaca", ttlSeconds: 3600 }),
  );
  const mentor = seedServingDb(t.app.db, (db) =>
    createPrincipal(db, {
      authMethod: "delegated",
      createdBy: odysseus.id,
      label: "Mentor",
      ttlSeconds: 3600,
    }),
  );
  const as = async (id: string, init: RequestInit = {}) => ({
    ...init,
    headers: {
      ...(init.headers as Record<string, string> | undefined),
      origin: "http://localhost",
      host: "localhost",
      cookie: (await generateSignedCookie("brain_ui_session", id, SECRET)).split(";")[0]!,
    },
  });

  const refusedTimings = await t.fetch(TIMINGS, await as(mentor.id));
  expect(refusedTimings.status, "APP_AGENT_TURN_TIMINGS_403").toBe(403);
  expect(await refusedTimings.json(), "APP_AGENT_TURN_TIMINGS_BODY").toEqual({
    error: "Owner access required",
  });
  const refusedRecovery = await t.fetch(RECOVER, await as(mentor.id, recover()));
  expect(refusedRecovery.status, "APP_AGENT_RECOVERY_403").toBe(403);
  expect(await refusedRecovery.json(), "APP_AGENT_RECOVERY_BODY").toEqual({
    error: "Owner access required",
  });
  const agentStatus = await (await t.fetch("/api/status", await as(mentor.id))).json();
  expect("safetyRecording" in agentStatus, "APP_AGENT_SAFETY_RECORDING_OMITTED").toBe(false);

  expect((await t.fetch(TIMINGS, await as(odysseus.id))).status, "APP_OWNER_READS_TIMINGS").toBe(
    200,
  );
  const ownerStatus = await (await t.fetch("/api/status", await as(odysseus.id))).json();
  expect(ownerStatus.safetyRecording, "APP_OWNER_SEES_SAFETY_RECORDING").toMatchObject({
    latched: false,
  });
  expect(
    (await t.fetch(RECOVER, await as(odysseus.id, recover()))).status,
    "APP_OWNER_RECOVERS",
  ).toBe(200);
});

/**
 * G2's Google stores on a running host (#5128; plan
 * docs/plans/google-workspace.md §7, "Approvals, inverses and undo", and §10,
 * "Disconnect, revocation and where Google data lives"): an expired inverse
 * is pruned within an hour on a running host, not only at start-up, while an
 * `unknown` one stays (#5577), and so does the row of a write still in
 * flight; and the owner's disconnect empties every G2 store the host owns for
 * the disconnected account, in its database and its Google ledger, whatever
 * chat the owner keeps, while another account's rows survive. The standalone
 * inverses in a shared ledger belong to a standalone home, since a standalone
 * write refuses the server's home: their purge is `brain google disconnect`'s
 * (packages/core/tests/google-disconnect.test.ts).
 *
 * The prune runs on a file-backed SQLite write worker under a test clock and
 * scheduler; the disconnect through `createApp` with a Google home, the real
 * credential and a fake OAuth endpoint. Keyless, offline, Odysseus fixtures
 * only.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { GoogleUndoListing } from "@schlessera/brain-ui-sdk/protocol";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { googleBrainId, openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import {
  GOOGLE_DISCONNECT_FILE,
  GOOGLE_GENERATION_FILE,
  GOOGLE_TOKEN_FILE,
  readGoogleDisconnectIntent,
  writeGoogleTokenFile,
  type GoogleTokenFetch,
} from "@schlessera/brain-common/internal/google-token";
import { createStandaloneGoogle } from "../../core/src/lib/google/standalone.js";
import { googlePolicy } from "../../core/tests/support/google.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { googleHostEnv } from "../src/config/env.js";
import { createUiDb } from "../src/db/client.js";
import { ambientPrincipalId } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { GOOGLE_HOST_STORES } from "../src/google/disconnect-store.js";
import * as googleHome from "../src/google/home.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { until } from "../../../tests/helpers/until";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { testServerConfig } from "./helpers/test-config.js";
import { GOOGLE_TEST_KEY, GOOGLE_WRITE_GRANT } from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
/** The account the host's token names, as Google spelled it; the write path keys its stores by it lower-cased. */
const ODYSSEUS = "odysseus@example.com";
/** Another account whose rows the same database and ledger hold: a disconnect of Odysseus's never touches them. */
const PENELOPE = "penelope@example.com";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function scratch(prefix: string) {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, `tmp/${prefix}`)));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** One inverse row as the write path stores it; `state` and `json` say what it records. */
function insertInverse(
  db: Database,
  row: {
    session: string;
    id: string;
    account: string;
    state: "prepared" | "confirmed" | "unknown" | "undoing" | "undone";
    operation?: "gmail.modify" | "gmail.draft.save";
    json?: Record<string, unknown>;
    snapshot?: string | null;
    createdAt: number;
    expiresAt: number;
  },
) {
  db.query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,operation,
    decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.session,
    row.id,
    `call-${row.id}`,
    `turn-${row.id}`,
    "odysseus-owner",
    "ithaca-brain",
    row.account,
    row.operation ?? "gmail.modify",
    1,
    row.state,
    JSON.stringify(row.json ?? { kind: "gmail.modify", changes: [] }),
    JSON.stringify({ labels: ["INBOX"] }),
    row.snapshot === undefined || row.snapshot === null
      ? null
      : new TextEncoder().encode(row.snapshot),
    row.createdAt,
    row.expiresAt,
  );
}

describe("the hourly inverse prune (#5128)", () => {
  /** A scheduler the test fires by hand: each check the host registered, its interval and whether it was cancelled. */
  function scheduler() {
    const checks: { check: () => void; ms: number; cancelled: boolean }[] = [];
    return {
      checks,
      every: (check: () => void, ms: number) => {
        const entry = { check, ms, cancelled: false };
        checks.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    };
  }

  test("google inverse prune: within one hourly pass on a running host an expired inverse and its snapshot are gone, an expired unknown one, a write still in flight and an unexpired one stay", async () => {
    const root = scratch("odysseus-google-prune-");
    const db = createUiDb(join(root, "ui.db")),
      writer = openSqliteWriter(db);
    cleanups.push(async () => {
      await writer.close();
      db.close();
    });
    db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1)").run();
    // An hour ago by the wall clock, so a start-up prune on the wall clock finds nothing expired either.
    const written = Date.now() - HOUR;
    // A draft save confirmed with the previous draft's snapshot, a modify whose outcome is unknown, both expiring
    // seven days after their write, and a modify one millisecond younger.
    insertInverse(db, {
      session: "ithaca",
      id: "fleece",
      account: ODYSSEUS,
      state: "confirmed",
      operation: "gmail.draft.save",
      json: { kind: "gmail.draft.save", action: "restore_snapshot" },
      snapshot: "The loom is unwoven by night.",
      createdAt: written,
      expiresAt: written + WEEK,
    });
    insertInverse(db, {
      session: "ithaca",
      id: "siren",
      account: ODYSSEUS,
      state: "unknown",
      json: { kind: "gmail.modify", changes: [], unknown_message_ids: ["19a0c3d2e4f50601"] },
      createdAt: written,
      expiresAt: written + WEEK,
    });
    insertInverse(db, {
      session: "ithaca",
      id: "loom",
      account: ODYSSEUS,
      state: "confirmed",
      createdAt: written + 1,
      expiresAt: written + WEEK + 1,
    });
    let now = written + HOUR;
    const clock = scheduler();
    const startup = await initializeGoogleWrites(
      createGoogleStateWrites(db, writer),
      () => {},
      async () => {},
      { now: () => now, every: clock.every },
    );
    cleanups.push(() => startup.close());
    const rows = () =>
      (
        db.query("SELECT inverse_id AS id FROM google_inverses ORDER BY inverse_id").all() as {
          id: string;
        }[]
      ).map((row) => row.id);
    expect(startup.ready(), "GOOGLE_PRUNE_HOST_READY").toBe(true);
    expect(rows(), "GOOGLE_PRUNE_NOTHING_BEFORE_EXPIRY").toEqual(["fleece", "loom", "siren"]);
    expect(
      clock.checks.map((entry) => entry.ms),
      "GOOGLE_PRUNE_SCHEDULED_HOURLY",
    ).toEqual([HOUR]);
    // A write of this process still in flight: start-up settled what a stopped process left, so its prepared
    // row is this write's own, and it settles the row itself.
    insertInverse(db, {
      session: "ithaca",
      id: "aeolus",
      account: ODYSSEUS,
      state: "prepared",
      createdAt: written,
      expiresAt: written + WEEK,
    });
    // The host keeps running past the expiry: the next hourly pass, and nothing else, removes the expired inverse.
    now = written + WEEK;
    await Promise.resolve(clock.checks[0]!.check());
    expect(rows(), "GOOGLE_PRUNE_EXPIRED_GONE_WITHIN_AN_HOUR").toEqual(["aeolus", "loom", "siren"]);
    expect(
      db.query("SELECT state FROM google_inverses WHERE inverse_id='siren'").get(),
      "GOOGLE_PRUNE_KEEPS_UNKNOWN",
    ).toEqual({ state: "unknown" });
    expect(
      db.query("SELECT state FROM google_inverses WHERE inverse_id='aeolus'").get(),
      "GOOGLE_PRUNE_KEEPS_A_WRITE_IN_FLIGHT",
    ).toEqual({ state: "prepared" });
    expect(
      db.query("SELECT COUNT(*) AS n FROM google_inverses WHERE snapshot IS NOT NULL").get(),
      "GOOGLE_PRUNE_SNAPSHOT_GONE",
    ).toEqual({ n: 0 });
    startup.close();
    expect(clock.checks[0]!.cancelled, "GOOGLE_PRUNE_STOPS_ON_CLOSE").toBe(true);
  });

  test("google inverse prune: no hourly pass runs before host start has settled the writes a stopped process left, and a failed pass is logged and tried again an hour later", async () => {
    let settling = true,
      failing = true;
    const pruned: number[] = [],
      logged: string[] = [];
    const clock = scheduler();
    // The settlement must run before any prune: an expired write a stopped process left becomes unknown and is kept (#5577).
    const state = {
      clearSendLocksAtHostStart: async () => {},
      settleInterruptedInversesAtHostStart: async () => {
        if (settling) throw new Error("the loom is busy");
        return { settled: 0, unreadable: [] };
      },
      pruneExpiredInverses: async (at: number) => {
        if (pruned.length > 0 && failing) {
          failing = false;
          throw new Error("the shroud is tangled");
        }
        pruned.push(at);
        return 0;
      },
    } as unknown as Parameters<typeof initializeGoogleWrites>[0];
    const startup = await initializeGoogleWrites(
      state,
      (message) => {
        logged.push(message);
      },
      async () => {},
      { now: () => 7, every: clock.every },
    );
    cleanups.push(() => startup.close());
    expect(startup.ready(), "GOOGLE_PRUNE_NOT_READY").toBe(false);
    expect(clock.checks.length, "GOOGLE_PRUNE_SCHEDULED").toBe(1);
    await Promise.resolve(clock.checks[0]!.check());
    expect(pruned, "GOOGLE_PRUNE_WAITS_FOR_SETTLEMENT").toEqual([]);
    settling = false;
    // Start-up's own retry, after its one-second backoff.
    await until(() => startup.ready(), "GOOGLE_PRUNE_RECOVERS_READY: writes ready again", 10_000);
    expect(pruned, "GOOGLE_PRUNE_AT_START").toEqual([7]);
    await Promise.resolve(clock.checks[0]!.check());
    expect(
      logged.filter((line) => line.includes("prune")),
      "GOOGLE_PRUNE_FAILURE_LOGGED",
    ).toEqual([expect.stringContaining("the next pass is in an hour")]);
    await Promise.resolve(clock.checks[0]!.check());
    expect(pruned, "GOOGLE_PRUNE_NEXT_PASS_RUNS").toEqual([7, 7]);
  }, 30_000);
});

describe("disconnect purges G2's stores (#5128)", () => {
  /** Sets an environment variable for this test, restored afterwards. */
  function env(name: string, value: string | undefined) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    cleanups.push(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  /**
   * A no-auth host as boot builds one, with a Google home whose token names Odysseus's account as Google spelled it,
   * the ledger beside its database, two chats and every G2 store holding rows of Odysseus's and of Penelope's account.
   */
  async function host(options: { key?: boolean; before?: (db: Database) => void } = {}) {
    const root = scratch("odysseus-google-purge-");
    // The database in a directory of its own: a Google home inside the database's directory is refused.
    const brain = join(root, "brain"),
      home = join(root, "google-home"),
      dbPath = join(root, "data", "ui.db");
    mkdirSync(brain);
    mkdirSync(join(root, "data"), { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    chmodSync(home, 0o700);
    // What the database holds before this host starts: a previous host's rows, or a fault.
    if (options.before) {
      const before = createUiDb(dbPath);
      try {
        options.before(before);
      } finally {
        before.close();
      }
    }
    await writeGoogleTokenFile(
      home,
      {
        version: 1,
        clientId: "ithaca-client.apps.example.com",
        clientSecret: "loom-client",
        refreshToken: "loom-refresh",
        account: { email: "Odysseus@Example.com" },
        scopes: [...GOOGLE_WRITE_GRANT],
        connectedAt: "2026-07-12T09:00:00Z",
      },
      GOOGLE_TEST_KEY,
    );
    env("BRAIN_UI_GOOGLE_HOME", home);
    env("BRAIN_UI_GOOGLE_TOKEN_KEY", options.key === false ? undefined : GOOGLE_TEST_KEY);
    env("BRAIN_GOOGLE_LEDGER", undefined);
    // Boot's worker masks are #4206's: here the home is placed where no worker mount reaches it.
    const layout = spyOn(googleHome, "googleHostLayout").mockImplementation((input) => ({
      brainPath: input.brainPath,
      ...(input.dbPath ? { dbPath: input.dbPath } : {}),
      workerMounts: [],
    }));
    cleanups.push(() => layout.mockRestore());
    const backend = makeFakeBackend({ id: "claude" });
    const app = await createFixtureApp({
      config: testServerConfig({ brain, db: dbPath }),
      observability: createRecordingObservability(),
      registry: createStaticBackendRegistry([backend], backend.id),
      // Google's revocation endpoint accepts the grant.
      googleOverrides: { fetch: async () => new Response(null, { status: 200 }) },
    });
    cleanups.push(() => app.close());
    const owner = ambientPrincipalId("none", "No authentication");
    for (const [id, title] of [
      ["ithaca", "Ithaca"],
      ["aeaea", "Aeaea"],
    ] as const)
      app.wsHost.catalog.persistSessionStub(id, title, null, "claude", owner);
    await app.wsHost.catalog.settled?.();
    // Seeded once the host serves: its start cleared the previous process's allowances and send locks.
    const now = Date.now();
    seedServingDb(app.db, (db) => {
      // Ithaca holds Google data and the owner keeps it: none of these rows is its content.
      db.query(
        "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES ('ithaca', 'Odysseus@example.com', ?)",
      ).run(now);
      insertInverse(db, {
        session: "ithaca",
        id: "fleece",
        account: ODYSSEUS,
        state: "confirmed",
        operation: "gmail.draft.save",
        json: { kind: "gmail.draft.save", action: "restore_snapshot" },
        snapshot: "The loom is unwoven by night.",
        createdAt: now,
        expiresAt: now + WEEK,
      });
      // A modify whose outcome is unknown, its unknown list, and an undo's recorded state (#4217).
      insertInverse(db, {
        session: "aeaea",
        id: "siren",
        account: ODYSSEUS,
        state: "unknown",
        json: { kind: "gmail.modify", changes: [], unknown_message_ids: ["19a0c3d2e4f50601"] },
        createdAt: now,
        expiresAt: now + WEEK,
      });
      insertInverse(db, {
        session: "aeaea",
        id: "bow",
        account: ODYSSEUS,
        state: "undone",
        json: {
          kind: "gmail.modify",
          changes: [],
          undo: { call_id: "undo-bow", started_at: now, dispatching: true, outcome: "done" },
        },
        createdAt: now,
        expiresAt: now + WEEK,
      });
      insertInverse(db, {
        session: "aeaea",
        id: "shroud",
        account: PENELOPE,
        state: "confirmed",
        createdAt: now,
        expiresAt: now + WEEK,
      });
      for (const [session, account] of [
        ["ithaca", ODYSSEUS],
        ["aeaea", PENELOPE],
      ] as const) {
        db.query(`INSERT INTO google_session_allowances (session_id,principal_id,brain_id,account_identity,operation,entity,
          host_epoch,policy_hash,granted_card_id,granted_at,expires_at,remaining_items) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          session,
          owner,
          "ithaca-brain",
          account,
          "gmail.modify",
          "INBOX",
          "ithaca-epoch",
          "ithaca-policy",
          `card-${session}`,
          now,
          now + HOUR,
          99,
        );
        db.query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
          created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          session,
          `card-${session}`,
          `turn-${session}`,
          owner,
          "ithaca-brain",
          account,
          `r-${session}`,
          "ithaca-epoch",
          now,
          now + HOUR,
        );
      }
    });
    const ledgerPath = googleHostEnv(dbPath).ledgerPath!;
    const ledger = openGoogleLedger(ledgerPath);
    for (const account of [ODYSSEUS, PENELOPE]) {
      ledger.remember(
        { principal_id: owner, brain_id: "ithaca-brain", account_identity: account },
        "gmail.modify",
        ["INBOX"],
        now,
      );
      const digest = (account === ODYSSEUS ? "a" : "b").repeat(64);
      ledger.reserveSentDigest(account, digest, now);
      ledger.confirmSentDigest(account, digest);
    }
    // `brain google gmail modify`'s record in the same ledger, made through a standalone home connected to the same
    // account (a standalone write refuses the server's home, #5128): that grant's undo record, which only
    // `brain google disconnect` in that home purges.
    ledger.prepareStandalone({
      id: "standalone-bow",
      brain_id: "ithaca-brain",
      account_identity: ODYSSEUS,
      operation: "gmail.modify",
      inverse: { kind: "gmail.modify", changes: [] },
      precondition: { labels: ["INBOX"] },
      created_at: now,
      expires_at: now + WEEK,
    });
    ledger.close();
    /** The accounts each host store still holds a row of, and those of Ithaca's rows. */
    const accounts = (sql: string) =>
      (app.db.query(sql).all() as { account: string }[]).map((row) => row.account);
    const ledgerAccounts = (table: string) => {
      const read = new Database(ledgerPath, { readonly: true });
      try {
        return (
          read
            .query(`SELECT account_identity AS account FROM ${table} ORDER BY account_identity`)
            .all() as { account: string }[]
        ).map((row) => row.account);
      } finally {
        read.close();
      }
    };
    const request = (method: "GET" | "POST", body?: unknown) =>
      app.fetch(
        new Request("http://localhost/api/google/disconnect", {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
      );
    return {
      app,
      root,
      brain,
      home,
      ledgerPath,
      request,
      inverses: () =>
        accounts(
          "SELECT DISTINCT account_identity AS account FROM google_inverses ORDER BY account_identity",
        ),
      allowances: () =>
        accounts(
          "SELECT DISTINCT account_identity AS account FROM google_session_allowances ORDER BY account_identity",
        ),
      locks: () => accounts("SELECT DISTINCT account FROM google_send_locks ORDER BY account"),
      ithaca: () =>
        accounts(`SELECT account_identity AS account FROM google_inverses WHERE session_id='ithaca'
          UNION ALL SELECT account_identity FROM google_session_allowances WHERE session_id='ithaca'
          UNION ALL SELECT account FROM google_send_locks WHERE session_id='ithaca'`),
      approvals: () => ledgerAccounts("remembered_approvals"),
      digests: () => ledgerAccounts("sent_digests"),
      standalone: () => ledgerAccounts("standalone_inverses"),
    };
  }

  /** What the purge empties, in order: #5124's home and G1b stores, then G2's. */
  const PURGES = [
    "google_home",
    ...GOOGLE_HOST_STORES,
    "google_inverses",
    "google_session_allowances",
    "google_send_locks",
    "google_remembered_approvals",
    "google_sent_digests",
  ];

  test("google host: the serving host holds a live lease on its start id, and its clean close ends it (#5604)", async () => {
    const h = await host();
    const path = h.app.db.filename;
    const leases = () => {
      const read = new Database(path, { readonly: true });
      try {
        return read.query("SELECT host_epoch,expires_at FROM google_host_leases").all() as {
          host_epoch: string;
          expires_at: number;
        }[];
      } finally {
        read.close();
      }
    };
    const serving = leases();
    expect(
      serving.map((lease) => lease.expires_at > Date.now()),
      "APP_HOLDS_LIVE_LEASE",
    ).toEqual([true]);
    await h.app.close();
    expect(
      leases().map((lease) => [lease.host_epoch, lease.expires_at <= Date.now()]),
      "APP_CLOSE_ENDS_LEASE",
    ).toEqual([[serving[0]!.host_epoch, true]]);
  }, 60_000);

  test("google host: the rows the serving host's own stores write name the host epoch it holds its lease on (#5604 item 32)", async () => {
    const h = await host();
    const state = h.app.wsHost.googleState!,
      reads = h.app.wsHost.googleReadGrants!;
    const at = Date.now();
    await state.commitGoogleDecision(
      {
        kind: "google_reversible_action",
        sessionId: "ithaca",
        turnId: "turn-loom",
        actor: "interactive",
        model: null,
        profile: "governed",
        payload: {
          callId: "call-loom",
          tool: "gmail_modify",
          operation: "gmail.modify",
          effect: "reversible",
          target: null,
          tainted: false,
          decision: "approved",
          admission: null,
          inverseId: "loom",
        },
      },
      {
        sessionId: "ithaca",
        inverseId: "loom",
        callId: "call-loom",
        turnId: "turn-loom",
        principalId: "odysseus",
        brainId: "ithaca-brain",
        accountIdentity: ODYSSEUS,
        operation: "gmail.modify",
        inverse: { kind: "gmail.modify", changes: [] },
        precondition: { labels: ["INBOX"] },
        snapshot: null,
        createdAt: at,
        expiresAt: at + HOUR,
      },
    );
    // The harness's confirmed inverse, written before the lease: an undo this host claims makes it this host's.
    expect(await state.claimInverseUndo("ithaca", "fleece", "undo-fleece"), "APP_CLAIMS_UNDO").toBe(
      true,
    );
    await reads.recordAnswer({
      id: "answer-loom",
      sessionId: "ithaca",
      turnId: "turn-loom",
      at,
      operation: "gmail.search",
      tool: "search_threads",
      choice: "ALLOW_ONCE",
      answeredBy: { kind: "grant", id: "grant-loom" },
      approval: {
        request: "read",
        operation: "gmail.search",
        tool: "search_threads",
        arguments: { query: "from:penelope" },
        choices: ["ALLOW_ONCE"],
        message: "Penelope waits at the loom",
        sessionGrant: false,
      },
    });
    const leased = (
      h.app.db
        .query("SELECT host_epoch FROM google_host_leases WHERE expires_at>?")
        .all(Date.now()) as { host_epoch: string }[]
    ).map((lease) => lease.host_epoch);
    expect(leased, "APP_HOLDS_ONE_LIVE_LEASE").toHaveLength(1);
    const epochOf = (sql: string) =>
      (h.app.db.query(sql).get() as { host_epoch: string | null } | null)?.host_epoch;
    expect(
      epochOf("SELECT host_epoch FROM google_inverses WHERE inverse_id='loom'"),
      "APP_WRITE_NAMES_LEASED_EPOCH",
    ).toBe(leased[0]);
    expect(
      epochOf("SELECT host_epoch FROM google_inverses WHERE inverse_id='fleece'"),
      "APP_UNDO_CLAIM_NAMES_LEASED_EPOCH",
    ).toBe(leased[0]);
    expect(
      epochOf("SELECT host_epoch FROM google_read_answers WHERE id='answer-loom'"),
      "APP_PENDING_ANSWER_NAMES_LEASED_EPOCH",
    ).toBe(leased[0]);
  }, 60_000);

  test("google host: start removes a stopped host's read grants and pending read answers only once it holds its lease (#5604 item 29)", async () => {
    let path = "";
    const h = await host({
      before: (db) => {
        path = db.filename;
        db.exec("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('troy',1,1)");
        // A host before the lease left a read grant and a read answer still waiting to be chosen.
        db.query(`INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,
          host_epoch,policy_hash,granted_at,expires_at,answered_count)
          VALUES ('grant-troy','troy','odysseus','ithaca-brain',?,'gmail.search','troy-epoch','ithaca-policy',?,?,0)`).run(
          ODYSSEUS,
          Date.now(),
          Date.now() + HOUR,
        );
        db.query(
          "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES ('answer-troy','troy','turn-troy',?,'{}',0)",
        ).run(Date.now());
        // This host cannot take its lease until the fault is lifted.
        db.exec(
          "CREATE TRIGGER lease_down BEFORE INSERT ON google_host_leases BEGIN SELECT RAISE(ABORT,'injected lease failure'); END",
        );
      },
    });
    const left = () =>
      h.app.db
        .query(
          "SELECT id FROM google_read_grants WHERE id='grant-troy' UNION ALL SELECT id FROM google_read_answers WHERE id='answer-troy'",
        )
        .all();
    expect(left(), "APP_READ_CLEANUP_WAITS_FOR_LEASE").toEqual([
      { id: "grant-troy" },
      { id: "answer-troy" },
    ]);
    const fault = new Database(path);
    try {
      fault.exec("DROP TRIGGER lease_down");
    } finally {
      fault.close();
    }
    // Start-up's own retry takes the lease, then clears what the stopped host left.
    await until(
      () => left().length === 0,
      () => `APP_READ_CLEANUP_ONCE_LEASED: ${JSON.stringify(left())}`,
      30_000,
    );
    expect(
      h.app.db
        .query("SELECT COUNT(*) AS n FROM google_host_leases WHERE expires_at>?")
        .get(Date.now()),
      "APP_LEASE_TAKEN_ON_RETRY",
    ).toEqual({ n: 1 });
  }, 90_000);

  test("google disconnect: no G2 store keeps a row of the disconnected account, the kept chat's included, and another account's rows survive", async () => {
    const h = await host();
    expect(h.inverses(), "BEFORE_INVERSES").toEqual([ODYSSEUS, PENELOPE]);
    const preview = (await (await h.request("GET")).json()) as { purges: string[] };
    expect(preview.purges, "DISCONNECT_PREVIEW_LISTS_G2_STORES").toEqual(PURGES);
    const answer = await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(answer.status, "DISCONNECT_ANSWERS").toBe(200);
    const result = (await answer.json()) as {
      status: string;
      account: string;
      stores: { store: string; outcome: string }[];
      chats: unknown;
    };
    // Inverses with their snapshots, the undo state each keeps and its unknown list: columns of the row (#4217).
    expect(h.inverses(), "DISCONNECT_PURGES_INVERSES").toEqual([PENELOPE]);
    expect(h.allowances(), "DISCONNECT_PURGES_SESSION_ALLOWANCES").toEqual([PENELOPE]);
    expect(h.locks(), "DISCONNECT_PURGES_SEND_LOCKS").toEqual([PENELOPE]);
    expect(h.approvals(), "DISCONNECT_PURGES_REMEMBERED_APPROVALS").toEqual([PENELOPE]);
    expect(h.digests(), "DISCONNECT_PURGES_SENT_DIGESTS").toEqual([PENELOPE]);
    // None of them is chat content: a chat the owner keeps keeps none of them (#5124's ruling, D3).
    expect(h.ithaca(), "KEPT_CHAT_KEEPS_NO_G2_ROW").toEqual([]);
    // The server's disconnect ends the server's grant only: another grant's undo record, same account or not, stays.
    expect(h.standalone(), "HOST_LEAVES_THE_STANDALONE_HOMES_INVERSES").toEqual([ODYSSEUS]);
    expect(result, "DISCONNECT_REPORTS_G2_STORES").toMatchObject({
      status: "complete",
      account: "Odysseus@Example.com",
      stores: PURGES.slice(1).map((store) => ({ store, outcome: "purged" })),
      chats: { deleted: [], kept: [{ sessionId: "ithaca", holdsGoogleData: true }], failed: [] },
    });
  }, 60_000);

  test("google disconnect: a chat's undo listing stays withheld for another account's change once the disconnected account's is deleted, and names neither (#5974)", async () => {
    const h = await host();
    const at = Date.now();
    seedServingDb(h.app.db, (db) => {
      for (const [id, account] of [
        ["loom", ODYSSEUS],
        ["web", PENELOPE],
      ] as const)
        insertInverse(db, {
          session: "ithaca",
          id,
          account,
          state: "confirmed",
          json: {
            kind: "gmail.modify",
            changes: [
              { message_id: `message-${id}`, add_label_ids: ["INBOX"], remove_label_ids: [] },
            ],
          },
          createdAt: at,
          expiresAt: at + WEEK,
        });
      // As the host's own writes name the brain, so its listing finds them.
      db.query("UPDATE google_inverses SET brain_id=?").run(googleBrainId(h.brain));
    });
    const listed = async () => {
      const answer = await h.app.fetch(
        new Request("http://localhost/api/sessions/ithaca/google/inverses"),
      );
      expect(answer.status).toBe(200);
      return (await answer.json()) as GoogleUndoListing;
    };
    const before = await listed();
    expect(
      before.inverses.filter((row) => row.undo.available).map((row) => row.inverseId),
      "TWO_ACCOUNTS_CONTROL",
    ).toEqual(expect.arrayContaining(["loom", "web"]));
    expect(before.withheld, "TWO_ACCOUNTS_CONNECTED").toBeUndefined();
    const answer = await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] });
    expect(await answer.json(), "TWO_ACCOUNTS_PURGED").toMatchObject({ status: "complete" });
    expect(
      h.app.db
        .query("SELECT inverse_id AS id FROM google_inverses WHERE session_id='ithaca'")
        .all(),
      "ONLY_OTHER_ACCOUNT_SURVIVES",
    ).toEqual([{ id: "web" }]);
    // The same answer as with both held back: it cannot say which of the two is deleted.
    expect(await listed(), "WITHHELD_NAMES_NO_CHANGE").toEqual({
      inverses: [],
      truncated: false,
      unknown: { count: 0, changes: [] },
      withheld: true,
    });
  }, 60_000);

  test("google disconnect: an account it cannot name empties every G2 store, as #5124's account-scoped store does", async () => {
    // Without the token key the token never opens, so the disconnected account is unknown.
    const h = await host({ key: false });
    const answer = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; account: string | null };
    expect(answer, "UNKNOWN_ACCOUNT_ANSWER").toMatchObject({
      status: "revocation_failed",
      account: null,
    });
    expect(
      [h.inverses(), h.allowances(), h.locks(), h.approvals(), h.digests()],
      "UNKNOWN_ACCOUNT_PURGES_EVERY_ROW",
    ).toEqual([[], [], [], [], []]);
  }, 60_000);

  /**
   * The governance receipts of one chat's Gmail writes, as `createGoogleWriteEngine` records them
   * (`packages/ui-server/src/google/write-engine.ts`): a reversible modify, a modify refused before its decision (an
   * `outward_action` whose input lists the message ids), a draft update with its draft's id and its undo, a draft
   * save recorded as an outward action with the draft's id and digest, and an approved send with the draft's id
   * and the send digest. Each id is the chat's own, so a test can tell which chat's receipts still name it.
   */
  function seedReceipts(
    db: Database,
    session: string,
    ids: { message: string; draft: string; digest: string },
  ) {
    const at = Date.parse("2026-07-12T09:15:00Z");
    const insert = (kind: string, payload: Record<string, unknown>) =>
      db
        .query(
          "INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES (?,?,?,?,1,'interactive',?)",
        )
        .run(session, `turn-${session}`, at, kind, JSON.stringify(payload));
    const reversible = (callId: string, operation: string, target: string) =>
      insert("google_reversible_action", {
        callId,
        tool: operation === "gmail.modify" ? "update_message_labels" : "update_draft",
        operation,
        effect: "reversible",
        target,
        tainted: false,
        decision: "approved",
        admission: null,
        inverseId: `inverse-${callId}`,
      });
    const outward = (
      callId: string,
      operation: string,
      input: Record<string, unknown>,
      target: string,
      decision: string,
    ) =>
      insert("outward_action", {
        tool: operation === "gmail.send" ? "send_draft" : "update_message_labels",
        action: "google_write",
        input: JSON.stringify(input),
        inputTruncated: false,
        target,
        historyRewrite: false,
        tainted: false,
        decision,
        rule: null,
        google: { callId, operation, effect: "irreversible" },
      });
    reversible(`${session}-modify`, "gmail.modify", "gmail.modify");
    outward(
      `${session}-modify-refused`,
      "gmail.modify",
      { items: 1, message_ids: [ids.message], operation: "gmail.modify" },
      "gmail.modify",
      "refused",
    );
    reversible(`${session}-draft`, "gmail.draft.save", ids.draft);
    outward(
      `${session}-draft-outward`,
      "gmail.draft.save",
      { bytes: 412, digest: ids.digest, draft_id: ids.draft, operation: "gmail.draft.save" },
      ids.draft,
      "approved",
    );
    outward(
      `${session}-send`,
      "gmail.send",
      { digest: ids.digest, draft_id: ids.draft, operation: "gmail.send" },
      ids.draft,
      "approved",
    );
  }

  test("google disconnect: no Gmail write receipt of a chat the owner did not keep holds a message id, draft id or send digest; a kept chat's receipts and other tools' outward actions stay unchanged (#5793)", async () => {
    const h = await host();
    const aeaea = {
        message: "19a0c3d2e4f5aea0",
        draft: "r-aeaea-circe-loom",
        digest: "c".repeat(64),
      },
      ithaca = {
        message: "19a0c3d2e4f5b1ca",
        draft: "r-ithaca-penelope-loom",
        digest: "d".repeat(64),
      };
    seedServingDb(h.app.db, (db) => {
      seedReceipts(db, "aeaea", aeaea);
      seedReceipts(db, "ithaca", ithaca);
      // A GitHub write's outward action in the same chat: not Google's, so disconnect never touches it.
      db.query(
        "INSERT INTO governance_events (session_id,turn_id,at,kind,schema_version,actor,payload) VALUES ('aeaea','turn-aeaea',?,'outward_action',1,'interactive',?)",
      ).run(
        Date.parse("2026-07-12T09:16:00Z"),
        JSON.stringify({
          tool: "Bash",
          action: "gh_write",
          input: 'gh issue comment 7 --body "The loom is unwoven by night"',
          inputTruncated: false,
          target: "ithaca/voyage",
          historyRewrite: false,
          tainted: false,
          decision: "approved",
          rule: null,
        }),
      );
    });
    const receiptsNaming = (id: string) =>
      (
        h.app.db
          .query(
            "SELECT COUNT(*) AS n FROM governance_events WHERE (kind='google_reversible_action' OR (kind='outward_action' AND json_extract(payload,'$.action')='google_write')) AND instr(payload, ?) > 0",
          )
          .get(id) as { n: number }
      ).n;
    const rowsOf = (where: string) =>
      h.app.db.query(`SELECT * FROM governance_events WHERE ${where} ORDER BY id`).all();
    const KEPT =
      "session_id='ithaca' AND (kind='google_reversible_action' OR (kind='outward_action' AND json_extract(payload,'$.action')='google_write'))";
    const GITHUB = "kind='outward_action' AND json_extract(payload,'$.action')='gh_write'";
    expect(
      [aeaea.message, aeaea.draft, aeaea.digest].map(receiptsNaming),
      "RECEIPTS_SEEDED_CONTROL",
    ).toEqual([1, 3, 2]);
    const kept = rowsOf(KEPT),
      github = rowsOf(GITHUB);
    expect(kept.length, "KEPT_RECEIPTS_SEEDED_CONTROL").toBe(5);
    const answer = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; stores: { store: string; outcome: string }[] };
    expect(
      [aeaea.message, aeaea.draft, aeaea.digest].map(
        (id) =>
          (
            h.app.db
              .query("SELECT COUNT(*) AS n FROM governance_events WHERE instr(payload, ?) > 0")
              .get(id) as { n: number }
          ).n,
      ),
      "RECEIPTS_HOLD_NO_GMAIL_ID",
    ).toEqual([0, 0, 0]);
    expect(
      rowsOf(
        "session_id='aeaea' AND (kind='google_reversible_action' OR (kind='outward_action' AND json_extract(payload,'$.action')='google_write'))",
      ),
      "RECEIPTS_OF_UNKEPT_CHAT_GONE",
    ).toEqual([]);
    expect(rowsOf(KEPT), "KEPT_CHAT_RECEIPTS_UNCHANGED").toEqual(kept);
    expect(rowsOf(GITHUB), "NON_GOOGLE_OUTWARD_UNCHANGED").toEqual(github);
    expect(answer, "RECEIPT_PURGE_ANSWER").toMatchObject({
      status: "complete",
      stores: expect.arrayContaining([{ store: "google_write_receipts", outcome: "purged" }]),
    });
  }, 60_000);

  /**
   * `brain google connect --write` run from the host's shell into its home, the remote flow: the attempt is started,
   * then completed from the redirect, with Google's code exchange answered offline. Answers the finished attempt, or
   * the refusal that stopped it.
   */
  async function connectFromShell(h: Awaited<ReturnType<typeof host>>) {
    googlePolicy(h.brain);
    const client = "ithaca-client.apps.example.com",
      credentials = join(h.root, "desktop.json");
    writeFileSync(
      credentials,
      JSON.stringify({ installed: { client_id: client, client_secret: "loom-client" } }),
    );
    const now = Date.parse("2026-07-12T11:00:00Z"),
      urls: URL[] = [];
    const claims = {
      iss: "https://accounts.google.com",
      aud: client,
      exp: now / 1000 + 3600,
      email_verified: true,
      email: "odysseus@example.com",
      sub: "110248495921238986420",
    };
    const exchange: GoogleTokenFetch = async () =>
      Response.json({
        refresh_token: "1//odysseus-reconnected-grant",
        access_token: "ya29.unused",
        token_type: "Bearer",
        scope:
          "https://www.googleapis.com/auth/gmail.readonly openid email https://www.googleapis.com/auth/gmail.modify",
        id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.loom-signature`,
      });
    const service = createStandaloneGoogle({
      root: h.brain,
      terminal: null,
      oauth: { fetch: exchange, now: () => now },
      stderr: (line) => {
        urls.push(new URL(line));
      },
      env: {
        BRAIN_UI_GOOGLE_HOME: h.home,
        BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
        BRAIN_GOOGLE_ROOT_UID: String(statSync("/").uid),
      },
    });
    const started = structuredClone(
      await service.connect({ write: true, remote: true, credentials }),
    );
    if (!started.ok) return started;
    const auth = urls.at(-1)!,
      redirect = new URL(auth.searchParams.get("redirect_uri")!);
    redirect.search = new URLSearchParams({
      state: auth.searchParams.get("state")!,
      code: "loom-auth-code",
    }).toString();
    return structuredClone(
      await service.connect({ write: true, remote: true, authUrl: redirect.href }),
    );
  }

  test("google disconnect: one whose ledger step failed keeps Google closed and refuses a connect, its leftovers out of reach, and the next confirm finishes it for the recorded account alone, after which connect succeeds (#5775)", async () => {
    const h = await host();
    // A ledger readable by others is refused before it is opened.
    chmodSync(h.ledgerPath, 0o644);
    const first = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; stores: { store: string; outcome: string }[] };
    expect(first.status, "LEDGER_FAILURE_IS_PARTIAL").toBe("partial");
    expect(
      first.stores.filter((store) => store.outcome === "failed").map((store) => store.store),
      "LEDGER_FAILURE_NAMES_ITS_STORES",
    ).toEqual(["google_remembered_approvals", "google_sent_digests"]);
    expect(
      [h.inverses(), h.allowances(), h.locks()],
      "LEDGER_FAILURE_STILL_PURGES_THE_DATABASE",
    ).toEqual([[PENELOPE], [PENELOPE], [PENELOPE]]);
    // The owner's status names the unfinished purge and where to confirm again, and nothing the ledger holds (#5974).
    const reported = async () =>
      (
        (await (await h.app.fetch(new Request("http://localhost/api/status"))).json()) as {
          google?: { disconnect: unknown };
        }
      ).google?.disconnect;
    expect(await reported(), "STATUS_NAMES_THE_UNFINISHED_PURGE").toEqual({
      phase: "ended",
      cause: null,
      at: expect.any(String),
      purge: { state: "unfinished", confirm: ["host"] },
    });
    // A connect of the same account refuses, naming what to do, and stores nothing: Google stays closed.
    const record = readFileSync(join(h.home, GOOGLE_DISCONNECT_FILE));
    const refused = await connectFromShell(h);
    expect(refused, "CONNECT_REFUSED_AFTER_LEDGER_FAILURE").toMatchObject({
      ok: false,
      operation: "connect",
      error: {
        code: "unavailable",
        reason: "disconnect_unfinished",
        message: expect.stringContaining("POST /api/google/disconnect"),
      },
    });
    expect(
      [
        existsSync(join(h.home, GOOGLE_TOKEN_FILE)),
        existsSync(join(h.home, GOOGLE_GENERATION_FILE)),
        readFileSync(join(h.home, GOOGLE_DISCONNECT_FILE)).equals(record),
      ],
      "CONNECT_REFUSAL_STORES_NOTHING",
    ).toEqual([false, false, true]);
    // The kept disconnect names the account it purges, as the token named it before it was removed, and that the
    // host's purge did not finish.
    expect(readGoogleDisconnectIntent(h.home), "UNFINISHED_PURGE_RECORDED").toMatchObject({
      state: "kept",
      intent: { account: "Odysseus@Example.com", purges: { host: "unfinished" } },
    });
    // The remembered approvals and digests it left are still in the ledger, and none is live: no write resolves an
    // account to act as, so none runs on a remembered approval, and no chat offers an Undo.
    expect([h.approvals(), h.digests()], "LEFTOVERS_STILL_IN_THE_LEDGER").toEqual([
      [ODYSSEUS, PENELOPE],
      [ODYSSEUS, PENELOPE],
    ]);
    const credential = h.app.wsHost.google!;
    expect(await credential.status(), "LEFTOVERS_GOOGLE_STAYS_CLOSED").toMatchObject({
      state: "unavailable",
      reason: "disconnected",
    });
    expect(
      await credential.resolveAccount(ODYSSEUS),
      "LEFTOVERS_NO_WRITE_ON_A_REMEMBERED_APPROVAL",
    ).toMatchObject({ ok: false, error: { code: "unavailable", reason: "disconnected" } });
    const undo = h.app.wsHost.googleTools?.undo;
    expect(undo, "LEFTOVERS_UNDO_HOST_CONTROL").toBeDefined();
    expect(
      (await Promise.all(["ithaca", "aeaea"].map((session) => undo!.list(session))))
        .flatMap((listing) => listing.inverses.map((entry) => entry.inverseId))
        .filter((id) => ["fleece", "siren", "bow"].includes(id)),
      "LEFTOVERS_NO_UNDO_OFFERED",
    ).toEqual([]);
    // The next confirm finishes the purge, for the account the kept disconnect recorded: the token is gone, and
    // another account's rows stay.
    chmodSync(h.ledgerPath, 0o600);
    const second = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string };
    expect(second.status, "RECONFIRM_FINISHES").toBe("complete");
    expect([h.approvals(), h.digests()], "RECONFIRM_PURGES_THE_RECORDED_ACCOUNT_ONLY").toEqual([
      [PENELOPE],
      [PENELOPE],
    ]);
    expect(
      readGoogleDisconnectIntent(h.home),
      "RECONFIRM_RECORDS_THE_PURGE_COMPLETE",
    ).toMatchObject({
      state: "kept",
      intent: { account: "Odysseus@Example.com", purges: { host: "complete" } },
    });
    expect(await reported(), "STATUS_NAMES_THE_COMPLETE_PURGE").toMatchObject({
      purge: { state: "complete", confirm: [] },
    });
    // Now a connect succeeds, and finds none of the leftovers.
    expect(await connectFromShell(h), "CONNECT_AFTER_FINISHED_PURGE").toMatchObject({
      ok: true,
      data: { account: "odysseus@example.com" },
    });
    expect(existsSync(join(h.home, GOOGLE_DISCONNECT_FILE)), "CONNECT_ENDS_THE_DISCONNECT").toBe(
      false,
    );
    expect(await credential.status(), "CONNECT_OPENS_GOOGLE").toMatchObject({
      state: "available",
    });
    expect(
      [h.inverses(), h.allowances(), h.locks(), h.approvals(), h.digests()],
      "CONNECT_FINDS_NO_LEFTOVERS",
    ).toEqual([[PENELOPE], [PENELOPE], [PENELOPE], [PENELOPE], [PENELOPE]]);
  });

  test("google disconnect: a retry with no token left purges the account the kept disconnect recorded, and no other account's (#5775)", async () => {
    const h = await host();
    chmodSync(h.ledgerPath, 0o644);
    const first = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; token: string };
    expect(first, "NO_TOKEN_FIRST_PARTIAL").toMatchObject({ status: "partial", token: "removed" });
    chmodSync(h.ledgerPath, 0o600);
    const second = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; account: string | null };
    expect(second, "NO_TOKEN_RETRY_COMPLETES").toMatchObject({ status: "complete", account: null });
    expect([h.approvals(), h.digests()], "NO_TOKEN_RETRY_PURGES_RECORDED_ACCOUNT_ONLY").toEqual([
      [PENELOPE],
      [PENELOPE],
    ]);
  });

  test("google disconnect: a retry after another account's token reached the home purges the recorded account's rows, not the token's (#5775)", async () => {
    const h = await host();
    chmodSync(h.ledgerPath, 0o644);
    const first = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string };
    expect(first.status, "RETRY_FIRST_PARTIAL").toBe("partial");
    // Penelope's grant reaches the home by hand or through a release before #5775; the purge is still Odysseus's.
    await writeGoogleTokenFile(
      h.home,
      {
        version: 1,
        clientId: "ithaca-client.apps.example.com",
        clientSecret: "loom-client",
        refreshToken: "loom-refresh-penelope",
        account: { email: PENELOPE },
        scopes: [...GOOGLE_WRITE_GRANT],
        connectedAt: "2026-07-12T10:00:00Z",
      },
      GOOGLE_TEST_KEY,
    );
    chmodSync(h.ledgerPath, 0o600);
    const second = (await (
      await h.request("POST", { reviewed: ["ithaca"], keep: ["ithaca"] })
    ).json()) as { status: string; account: string | null };
    expect(second, "RETRY_WITH_ANOTHER_TOKEN").toMatchObject({
      status: "complete",
      account: PENELOPE,
    });
    expect(
      [h.inverses(), h.allowances(), h.locks(), h.approvals(), h.digests()],
      "RETRY_PURGES_RECORDED_ACCOUNT_ONLY",
    ).toEqual([[PENELOPE], [PENELOPE], [PENELOPE], [PENELOPE], [PENELOPE]]);
  });
});

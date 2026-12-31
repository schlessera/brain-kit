/**
 * What one damaged inbox row stops (`docs/decisions/sqlite-row-reads.md`).
 * Inbox records decide what autonomous work may read, spend and repeat, so a
 * read refuses a damaged one by name; it never reads as absent, free or
 * qualified.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";
import { SHARE_STAGING_DIR } from "@schlessera/brain-ui-sdk/protocol";
import type { ModelPricing } from "../src/pricing/model-pricing.js";

import { ProviderThreadRefusedError } from "../src/brain/provider-mask-refusal.js";
import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import type { InboxActionItem } from "@schlessera/brain-ui-sdk/protocol";
import { governancePolicyReaderFor } from "../src/brain/governance-policy.js";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createShareRoutes } from "../src/routes/share.js";
import type { BrainClient } from "../src/brain/client.js";
import { enforceInboxActionCap, sweepInboxLifecycle } from "../src/inbox/actions.js";
import { createHygieneReview } from "../src/inbox/hygiene-review.js";
import { createInboxRuntime } from "../src/inbox/runtime.js";
import { createInboxBudget, type InboxBudgetOperation } from "../src/inbox/budget.js";
import { createInboxIntake } from "../src/inbox/intake.js";
import { inboxThreadAwaitingSettlement } from "../src/inbox/lifetime.js";
import { createActionNotifier, noticeDestination } from "../src/inbox/notify.js";
import { admitOriginThread, recordInboxProvenance } from "../src/inbox/provenance.js";
import { createInboxStore } from "../src/inbox/store.js";
import { registerInboxWrites } from "../src/inbox/write-runtime.js";
import { completedCallsForRun } from "../src/inbox/yield.js";
import { until } from "../../../tests/helpers/until.js";
import { openTestSqliteWriter } from "./helpers/seed-ui-db.js";

const NOW = Date.UTC(2026, 6, 12, 9);
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Two arrivals; `circe` is the one a test damages. A named file gets the host's write worker. */
function setup(file?: string) {
  const root = mkdtempSync(join(tmpdir(), "brain-inbox-rows-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "notes"));
  const db = createUiDb(file ? join(root, file) : ":memory:");
  cleanup.push(() => db.close());
  if (file) {
    const writer = openTestSqliteWriter(db);
    cleanup.push(() => writer.close());
    registerInboxWrites(db, writer);
  }
  const store = createInboxStore(db, { now: () => NOW });
  const arrive = (id: string, stagingId = `staging-${id}`) =>
    store.ingest({
      threadId: id,
      itemId: `work-${id}`,
      dedupKey: `key-${id}`,
      stagingId,
      source: "share",
      stakes: 2,
      expiresAt: NOW + 86_400_000,
    });
  for (const id of ["aeolus", "circe"]) arrive(id);
  return { root, db, store, arrive };
}
/** Write past the constraints, as an edit by hand or a corrupt page would. */
function damage(db: Database, sql: string, ...params: Array<string | number | Uint8Array | null>) {
  db.exec("PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF");
  db.query(sql).run(...params);
}
const decision = (thread: string, at: number): InboxActionItem => ({
  id: `decide-${thread}`,
  dedupKey: `decide-${thread}`,
  threadId: thread,
  queue: "actions",
  type: "approve",
  status: "pending",
  version: 1,
  createdAt: at,
  updatedAt: at,
  expiresAt: at + 86_400_000,
  payload: { title: `Odysseus: ${thread}`, detail: "Decide before the fleet sails." },
  options: [{ id: "dismiss", label: "Dismiss", effect: { kind: "dismiss" } }],
});
const RESERVATION = `INSERT INTO inbox_budget_reservations
  (id, operation_key, item_id, attempt, purpose, run_id, principal_id, model, billing_mode,
   local_day, reserve_kind, reserved_cost_usd, reserved_turns, status, started_at, runtime_acquired_at)
  VALUES ('r1', 'k1', 'work-circe', 1, 'execute', ?, 'odysseus', 'model', 'api',
          '2026-07-12', 'normal', ?, 1, 'active', ?, ?)`;

describe("inbox store", () => {
  test("a damaged thread is refused alone, and never published as a partial snapshot", () => {
    const { db, store } = setup();
    damage(db, "UPDATE inbox_threads SET deadline = 'unreadable' WHERE id = 'circe'");
    expect(() => store.getThread("circe")).toThrow(
      'The inbox thread row\'s column "deadline" must be a number or null, but it is text.',
    );
    expect(store.getThread("aeolus")?.id).toBe("aeolus");
    expect(() => store.snapshot()).toThrow(RowShapeError);
  });

  test("a damaged item, change and checkpoint are refused", () => {
    const { db, store } = setup();
    damage(db, "UPDATE inbox_items SET dedup_key = ? WHERE id = 'work-circe'", Buffer.from("k"));
    expect(() => store.getItem("work-circe")).toThrow(RowShapeError);
    expect(store.getItem("work-aeolus")?.id).toBe("work-aeolus");
    damage(db, "UPDATE inbox_changes SET seq = 'unreadable' WHERE change_id = 2");
    expect(() => store.changesSince(0)).toThrow(RowShapeError);
    damage(
      db,
      "INSERT INTO inbox_checkpoints VALUES ('c1', 'circe', NULL, NULL, 'unreadable', 1, 'run', '', '{}')",
    );
    expect(() => store.checkpoints("circe")).toThrow(RowShapeError);
    expect(store.checkpoints("aeolus")).toEqual([]);
  });
});

test("a damaged reservation is not a free hole in the budget", () => {
  const { db } = setup();
  const budget = createInboxBudget(db, {
    now: () => NOW,
    config: {
      spendUsd: 5,
      turns: 10,
      emergencySpendUsd: 0,
      emergencyTurns: 0,
      timeZone: "UTC",
      unpricedUsdPerToken: 0.01,
    },
    pricing: { resolve: () => null } as Pick<ModelPricing, "resolve">,
  });
  damage(db, RESERVATION, "run-1", "unreadable", NOW, NOW);
  const operation: InboxBudgetOperation = {
    purpose: "execute",
    runId: "run-2",
    principalId: "odysseus",
    model: "model",
    billingMode: "api",
    maximumTokens: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
  };
  expect(() => budget.claim("work-aeolus", operation, NOW + 60_000)).toThrow(RowShapeError);
  expect(db.query("SELECT count(*) AS n FROM inbox_budget_reservations").get()).toEqual({ n: 1 });
});

test("a damaged run never reads as settled or its calls as repeatable", () => {
  const { db } = setup();
  damage(db, RESERVATION, "run-1", 1, NOW, NOW);
  damage(db, "UPDATE inbox_budget_reservations SET status = ?", Buffer.from("settled"));
  expect(() => inboxThreadAwaitingSettlement(db, "circe")).toThrow(RowShapeError);
  damage(
    db,
    "INSERT INTO inbox_completed_tool_calls VALUES ('c1', 'work-circe', 'run-1', ?, '{}', 1)",
    Buffer.from("write"),
  );
  expect(() => completedCallsForRun(db, "run-1")).toThrow(RowShapeError);
});

test("a damaged provenance record leaves its thread refused", async () => {
  const { root, db, store } = setup();
  store.commit([{ kind: "item", item: decision("circe", NOW) }]);
  // Only the decision's text is left for the thread to show.
  db.query("UPDATE inbox_items SET deleted_at = ? WHERE id = 'work-circe'").run(NOW);
  recordInboxProvenance(db, { item: "decide-circe" }, { origin: "server" }, NOW);
  damage(db, RESERVATION, "run-1", 1, NOW, NOW);
  const admit = () =>
    admitOriginThread(db, root, {
      runId: "run-1",
      threadId: "circe",
      masked: ["me"],
      policyHash: governancePolicyReaderFor(root).load().hash,
    });
  // The record qualifies its thread, so what refuses below is the damage.
  expect((await admit()).threadId).toBe("circe");
  db.exec("DROP TRIGGER inbox_provenance_no_update");
  damage(db, "UPDATE inbox_provenance SET evidence = ?", Buffer.from("unreadable"));
  await expect(admit()).rejects.toBeInstanceOf(ProviderThreadRefusedError);
  // Text derived from the damaged subject gets no record either.
  recordInboxProvenance(
    db,
    { item: "work-aeolus" },
    { derivedFrom: { item: "decide-circe" } },
    NOW,
  );
  expect(db.query("SELECT count(*) AS n FROM inbox_provenance").get()).toEqual({ n: 1 });
});

test("a damaged intake receipt never frees its staged arrival for removal", async () => {
  const { root, db } = setup();
  const intake = createInboxIntake(db, root);
  cleanup.push(() => intake.close());
  damage(
    db,
    `INSERT INTO inbox_intake_receipts
       (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state)
     VALUES (?, 'share', 'odysseus', 'key', 'hash', 1, ?, 'preparing')`,
    Buffer.from("staging-circe"),
    NOW * 2,
  );
  expect(() => intake.protectedIds()).toThrow(RowShapeError);
});

test("a share recorded beside a damaged receipt is answered, and cleanup resumes after the repair", async () => {
  const { root, db } = setup();
  const errors: string[] = [];
  const log = {
    emit: (record: LogRecord) => void errors.push(`${record.body}: ${record.attributes?.error}`),
  } as unknown as Logger;
  const intake = createInboxIntake(db, root, log);
  cleanup.push(() => intake.close());
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86_400,
  });
  const app = new Hono<AppEnv>()
    .use(async (c, next) => {
      c.set("principal", principal);
      await next();
    })
    .route(
      "/",
      createShareRoutes({ brainRoot: root, allowedOrigins: [], trustProxy: false, log, intake }),
    );
  const share = async (text: string) => {
    const body = new FormData();
    body.set("text", text);
    const response = await app.request("/share", { method: "POST", body });
    return { status: response.status, body: (await response.json()) as { id?: string } };
  };
  const staging = join(root, SHARE_STAGING_DIR);
  const staged = () => readdirSync(staging).sort();
  const expired = (name: string) => {
    mkdirSync(join(staging, name), { recursive: true });
    utimesSync(join(staging, name), new Date(0), new Date(0));
  };
  // One arrival nobody claims any more, and one whose claim cannot be read.
  expired("unclaimed");
  expired("staging-circe");
  damage(
    db,
    `INSERT INTO inbox_intake_receipts
       (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state)
     VALUES (?, 'share', 'odysseus', 'key', 'hash', 1, ?, 'preparing')`,
    Buffer.from("staging-circe"),
    Date.now() * 2,
  );
  const failed =
    'share staging prune failed: The intake receipt row\'s column "staging_id" must be text, but it is a blob.';
  const start = Date.now();
  const clock = spyOn(Date, "now");
  cleanup.push(() => clock.mockRestore());
  const later = (minutes: number) => clock.mockImplementation(() => start + minutes * 60_000);

  later(0);
  const first = await share("The raft is ready.");
  expect(first.status, "RECORDED_SHARE_ANSWERED").toBe(201);
  // The same share again is the same arrival; another is its own.
  expect(await share("The raft is ready.")).toEqual(first);
  const second = await share("The mast is stepped.");
  expect(second.status).toBe(201);
  later(11);
  const third = await share("The sail is bent on.");
  expect(third.status).toBe(201);
  const arrivals = [first, second, third].map((answer) => answer.body.id!);
  expect(staged(), "NOTHING_PRUNED").toEqual(["staging-circe", "unclaimed", ...arrivals].sort());
  // Once for each interval, not for each share.
  expect(errors).toEqual([failed, failed]);

  // A receipt's identifier never changes in place, so a readable copy replaces it.
  db.run(`INSERT INTO inbox_intake_receipts
            (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state)
          SELECT CAST(staging_id AS TEXT), source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state
            FROM inbox_intake_receipts WHERE typeof(staging_id) = 'blob'`);
  db.run("DELETE FROM inbox_intake_receipts WHERE typeof(staging_id) = 'blob'");
  later(22);
  expect((await share("The raft is ready.")).body.id).toBe(first.body.id);
  await until(() => !staged().includes("unclaimed"));
  expect(staged()).toEqual(["staging-circe", ...arrivals].sort());
  expect(errors).toHaveLength(2);
});

/** The columns a log says were damaged, in order. */
function reports() {
  const records: LogRecord[] = [];
  return {
    log: { emit: (record: LogRecord) => void records.push(record) } as unknown as Logger,
    columns: () =>
      records
        .filter((record) => record.body === "damaged stored row left out")
        .map((record) => /column "(\w+)"/.exec(String(record.attributes?.error))?.[1]),
  };
}
const BLOB = Buffer.from("unreadable");

describe("Action notices", () => {
  const ENDPOINT = "https://push.example.test/raft";
  const AT = NOW + 60_000;
  /** One owner's two blocking decisions, `decide-aeolus` and `decide-circe`, and a device in UTC. */
  function notified() {
    const { db, store } = setup();
    db.query(
      `INSERT INTO principals (id, kind, auth_method, label, created_at, expires_at)
       VALUES ('odysseus', 'owner', 'password', 'Odysseus', 1, ?)`,
    ).run(NOW + 86_400_000);
    db.query(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, principal_id, time_zone)
       VALUES (?, 'k', 'a', 1, 'odysseus', 'UTC')`,
    ).run(ENDPOINT);
    for (const id of ["aeolus", "circe"]) store.commit([{ kind: "item", item: decision(id, NOW) }]);
    // A blocking decision is due for a notice whatever its score.
    db.exec(`INSERT INTO inbox_action_contexts
      (item_id, class_key, evidence_boundary, suppression_until, reraise_condition, options_json, blocking_escalation)
      SELECT id, 'class', 'boundary', 0, 'none', '[]', 1 FROM inbox_items WHERE queue = 'actions'`);
    const { log, columns } = reports();
    const notices = createActionNotifier(db, { now: () => NOW, log });
    const joined = () =>
      db.query("SELECT item_id FROM inbox_notice_constituents ORDER BY item_id").all();
    const attempt = () => notices.beginAttempt({ endpoint: ENDPOINT, principalId: "odysseus" }, AT);
    const sent = (attemptId: number) =>
      db
        .query(
          `SELECT e.item_id FROM inbox_notice_attempt_components c
           JOIN inbox_notice_episodes e ON e.id = c.episode_id WHERE c.attempt_id = ?`,
        )
        .all(attemptId);
    return { db, store, notices, columns, joined, attempt, sent };
  }
  const AEOLUS = [{ item_id: "decide-aeolus" }];

  test("a damaged episode, Action or thread loses its own notice, never another's", () => {
    for (const [sql, column] of [
      [
        "UPDATE inbox_notice_episodes SET started_at = 'unreadable' WHERE item_id = 'decide-circe'",
        "started_at",
      ],
      ["UPDATE inbox_items SET deleted_at = 'unreadable' WHERE id = 'decide-circe'", "deleted_at"],
      ["UPDATE inbox_threads SET stakes = 'unreadable' WHERE id = 'circe'", "stakes"],
    ] as const) {
      const f = notified();
      f.db.exec("DROP TRIGGER inbox_notice_episode_identity");
      damage(f.db, sql);
      f.notices.enroll(NOW);
      f.notices.enroll(NOW);
      expect(f.joined(), `${column}: ENROLL_CONTAINED`).toEqual(AEOLUS);
      expect(f.columns(), `${column}: ENROLL_REPORTED_ONCE`).toEqual([column]);
    }
  });

  test("a decision damaged after it joined, or with an unreadable attempt, leaves the send alone", () => {
    const f = notified();
    f.notices.enroll(NOW);
    damage(f.db, "UPDATE inbox_threads SET stakes = 'unreadable' WHERE id = 'circe'");
    const attempt = f.attempt();
    expect(attempt?.count, "ATTEMPT_COUNTS_WHAT_IT_CARRIES").toBe(1);
    expect(f.sent(attempt!.attemptId)).toEqual(AEOLUS);
    expect(f.columns()).toEqual(["stakes"]);

    const g = notified();
    g.notices.enroll(NOW);
    const episode = g.db
      .query("SELECT episode_id, batch_id FROM inbox_notice_constituents WHERE item_id = ?")
      .get("decide-circe") as { episode_id: string; batch_id: number };
    g.db.exec(`INSERT INTO inbox_notice_attempts
      (id, destination, principal_id, attempted_at, outcome, count, payload_json)
      SELECT 900, destination, principal_id, attempted_at, 'failed', 1, '{}' FROM (SELECT
        '${noticeDestination(ENDPOINT)}' AS destination, 'odysseus' AS principal_id, 1 AS attempted_at)`);
    g.db
      .query(
        "INSERT INTO inbox_notice_attempt_components (attempt_id, episode_id, batch_id) VALUES (900, ?, ?)",
      )
      .run(episode.episode_id, episode.batch_id);
    g.db.exec("DROP TRIGGER inbox_notice_attempt_frozen");
    damage(g.db, "UPDATE inbox_notice_attempts SET outcome = ? WHERE id = 900", BLOB);
    // Whether that attempt was delivered is unknown, so its decision is not sent again.
    expect(g.sent(g.attempt()!.attemptId), "UNKNOWN_ATTEMPT_NOT_REPEATED").toEqual(AEOLUS);
    expect(g.columns()).toEqual(["outcome"]);
  });

  test("a damaged device zone holds that device's notices, and throws at no other", () => {
    const f = notified();
    f.notices.enroll(NOW);
    damage(f.db, "UPDATE push_subscriptions SET time_zone = ?", BLOB);
    expect(f.attempt(), "DAMAGED_ZONE_WAITS").toBeNull();
    expect(f.columns()).toEqual(["time_zone"]);
    f.db.query("UPDATE push_subscriptions SET time_zone = 'UTC'").run();
    expect(f.attempt()?.count, "REPAIRED_ZONE_SENDS").toBe(2);
  });

  test("a damaged client or update stops no other client's summary, and is not marked as reported", () => {
    const f = notified();
    for (const id of ["aeolus", "circe"])
      f.store.commit([
        {
          kind: "item",
          item: {
            ...decision(id, NOW),
            id: `fyi-${id}`,
            dedupKey: `fyi-${id}`,
            type: "fyi",
            options: [],
          },
        },
      ]);
    for (const clientId of ["mast", "raft"])
      f.notices.reportZone({ principalId: "odysseus", clientId }, "UTC", undefined, NOW);
    damage(
      f.db,
      "UPDATE inbox_notice_clients SET dismissed_at = 'unreadable' WHERE client_id = 'mast'",
    );
    const [{ data_json: stored }] = f.db
      .query("SELECT data_json FROM inbox_items WHERE id = 'fyi-circe'")
      .all() as [{ data_json: string }];
    damage(
      f.db,
      "UPDATE inbox_items SET data_json = ? WHERE id = 'fyi-circe'",
      Buffer.from(stored),
    );
    expect(f.notices.generateDue(NOW), "OTHER_CLIENT_SUMMARIZED").toBe(1);
    expect(f.columns()).toEqual(["dismissed_at", "data_json"]);
    const updates = (at: number) => {
      const digest = f.notices.digest({ principalId: "odysseus", clientId: "raft" }, at);
      return digest.status === "ready" ? digest.latest?.updates.map((u) => u.itemId) : digest;
    };
    expect(updates(NOW)).toEqual(["fyi-aeolus"]);
    damage(f.db, "UPDATE inbox_items SET data_json = ? WHERE id = 'fyi-circe'", stored);
    expect(updates(NOW + 8 * 3_600_000), "REPAIRED_UPDATE_REPORTED").toEqual(["fyi-circe"]);
  });
});

describe("the inbox drain", () => {
  /** From the worker, errors and reports cross to the server's thread. */
  const WRITERS: Array<[string, string | undefined]> = [
    ["in process", undefined],
    ["in the write worker", "ui.sqlite"],
  ];
  /** A runtime with no dispatcher: recovery, sweep and cleanup, as every host runs them at start. */
  function drained(f: ReturnType<typeof setup>, engine: Record<string, unknown> = {}, at = NOW) {
    const { log, columns } = reports();
    const runtime = createInboxRuntime(f.db, {
      log,
      brainRoot: f.root,
      now: () => at,
      timers: { setInterval: () => 0 as never, clearInterval: () => {} },
      ...engine,
    });
    cleanup.push(() => runtime.close());
    return { runtime, columns };
  }
  const status = (db: Database, id: string) =>
    (db.query("SELECT status FROM inbox_items WHERE id = ?").get(id) as { status: string }).status;
  const claim = (f: ReturnType<typeof setup>, id: string, runId: string) =>
    f.store.commit([
      {
        kind: "transition",
        itemId: id,
        expectedVersion: 1,
        to: "claimed",
        leaseUntil: NOW + 1,
        runId,
      },
    ]);

  test.each(WRITERS)(
    "start recovers the other claims past a damaged item and reservation, %s",
    async (_, file) => {
      const f = setup(file);
      for (const id of ["aeolus", "circe"]) claim(f, `work-${id}`, `run-${id}`);
      damage(f.db, "UPDATE inbox_items SET dedup_key = ? WHERE id = 'work-circe'", BLOB);
      damage(f.db, RESERVATION, "run-circe", "unreadable", NOW, null);
      // A readable reservation whose run's recorded cost is damaged: not settled as free.
      f.arrive("scylla");
      claim(f, "work-scylla", "run-scylla");
      damage(
        f.db,
        RESERVATION.replace("'r1', 'k1', 'work-circe'", "'r2', 'k2', 'work-scylla'"),
        "run-scylla",
        1,
        NOW,
        null,
      );
      damage(
        f.db,
        `INSERT INTO activity_run_rollups (run_id, name, origin, started_at, effective_cost_usd)
       VALUES ('run-scylla', 'turn', 'autonomous', 1, 'unreadable')`,
      );
      const { runtime, columns } = drained(f, {}, NOW + 2);
      await runtime.ready;
      expect(status(f.db, "work-aeolus"), "OTHER_CLAIM_RECOVERED").toBe("ready");
      expect(status(f.db, "work-circe")).toBe("claimed");
      // Never settled at a guess: it keeps its whole charge and its day stays refused.
      expect(f.db.query("SELECT status FROM inbox_budget_reservations").all()).toEqual([
        { status: "active" },
        { status: "active" },
      ]);
      expect(columns()).toEqual(["reserved_cost_usd", "effective_cost_usd", "dedup_key"]);
      expect(await runtime.tick(), "NEXT_PASS_COMPLETES").not.toHaveProperty("failed");
      damage(f.db, "UPDATE inbox_items SET dedup_key = 'key-circe' WHERE id = 'work-circe'");
      await runtime.tick();
      expect(status(f.db, "work-circe"), "REPAIRED_CLAIM_RECOVERED").toBe("ready");
    },
  );

  test("a sweep step that meets a damaged row undoes itself alone", async () => {
    const f = setup();
    for (const id of ["aeolus", "circe"]) {
      f.store.commit([{ kind: "item", item: decision(id, NOW) }]);
      // Two items blocked by each decision, so retiring one changes a row before the damaged one.
      for (const block of ["a", "b"]) {
        f.store.commit([
          {
            kind: "item",
            item: {
              id: `${block}-${id}`,
              dedupKey: `${block}-${id}`,
              threadId: id,
              queue: "queue",
              type: "execute",
              status: "ready",
              version: 1,
              createdAt: NOW,
              updatedAt: NOW,
              expiresAt: NOW + 10 * 86_400_000,
              attempts: 0,
              maxAttempts: 3,
              payload: { instruction: "Repair the raft." },
            },
          },
        ]);
        claim(f, `${block}-${id}`, `run-${block}-${id}`);
        f.store.commit([
          {
            kind: "transition",
            itemId: `${block}-${id}`,
            expectedVersion: 2,
            to: "blocked",
            blockedByItemId: `decide-${id}`,
          },
        ]);
      }
    }
    damage(f.db, "UPDATE inbox_items SET dedup_key = ? WHERE id = 'b-circe'", BLOB);
    const { runtime, columns } = drained(f, {}, NOW + 2 * 86_400_000);
    await runtime.ready;
    const statuses = (id: string) =>
      [`decide-${id}`, `a-${id}`, `b-${id}`].map((item) => status(f.db, item));
    expect(statuses("aeolus"), "OTHER_DECISION_EXPIRED").toEqual([
      "expired",
      "superseded",
      "superseded",
    ]);
    expect(statuses("circe"), "DAMAGED_STEP_WHOLE").toEqual(["pending", "blocked", "blocked"]);
    expect(columns()).toEqual(["dedup_key"]);
  });

  test("a damaged decision keeps its place under the cap and is never the one dropped", () => {
    const f = setup();
    for (const id of ["aeolus", "circe"])
      f.store.commit([{ kind: "item", item: decision(id, NOW) }]);
    damage(f.db, "UPDATE inbox_threads SET stakes = 'unreadable' WHERE id = 'circe'");
    enforceInboxActionCap(f.db, 2, NOW);
    expect(["aeolus", "circe"].map((id) => status(f.db, `decide-${id}`))).toEqual([
      "pending",
      "pending",
    ]);
    enforceInboxActionCap(f.db, 1, NOW);
    expect(["aeolus", "circe"].map((id) => status(f.db, `decide-${id}`))).toEqual([
      "dropped",
      "pending",
    ]);
  });

  test.each(WRITERS)(
    "a damaged cleanup keeps its staging while the others go, %s",
    async (_, file) => {
      const f = setup(file);
      const staging = {
        ithaca: "00000000-0000-4000-8000-000000000001",
        troy: "00000000-0000-4000-8000-000000000002",
      };
      for (const id of ["ithaca", "troy"] as const) {
        mkdirSync(join(f.root, SHARE_STAGING_DIR, staging[id]), { recursive: true });
        f.arrive(id, staging[id]);
        claim(f, `work-${id}`, `run-${id}`);
        f.store.commit([
          { kind: "transition", itemId: `work-${id}`, expectedVersion: 2, to: "done" },
        ]);
      }
      sweepInboxLifecycle(f.db, NOW);
      const cleanups = f.db
        .query(
          "SELECT id, thread_id FROM inbox_items WHERE type = 'cleanup_pending' ORDER BY thread_id",
        )
        .all() as Array<{ id: string; thread_id: string }>;
      expect(cleanups.map((row) => row.thread_id)).toEqual(["ithaca", "troy"]);
      damage(f.db, "UPDATE inbox_items SET dedup_key = ? WHERE id = ?", BLOB, cleanups[0]!.id);
      const { runtime, columns } = drained(f);
      await runtime.ready;
      expect(readdirSync(join(f.root, SHARE_STAGING_DIR)), "OTHER_STAGING_REMOVED").toEqual([
        staging.ithaca,
      ]);
      expect(status(f.db, cleanups[1]!.id)).toBe("done");
      expect(columns()).toEqual(["dedup_key"]);
    },
  );

  test("ready work of a damaged thread waits while other work is claimed", async () => {
    const f = setup();
    damage(f.db, "UPDATE inbox_threads SET projection_seq = ? WHERE id = 'circe'", BLOB);
    // First by its stakes, and readable, but what decides whether it may run is not.
    f.arrive("ajax");
    damage(f.db, "UPDATE inbox_threads SET stakes = 3 WHERE id = 'ajax'");
    damage(
      f.db,
      `INSERT INTO inbox_checkpoints
      VALUES ('c1', 'ajax', NULL, NULL, 'unreadable', 1, 'run', '', '{}')`,
    );
    const dispatched: string[] = [];
    const { runtime, columns } = drained(f, {
      budget: {
        config: {
          spendUsd: 5,
          turns: 10,
          emergencySpendUsd: 0,
          emergencyTurns: 0,
          timeZone: "UTC",
          unpricedUsdPerToken: 0.01,
        },
        pricing: { resolve: () => null },
      },
      claimable: (item: { threadId: string }) => f.store.checkpoints(item.threadId).length === 0,
      operation: (item: { id: string }): InboxBudgetOperation => ({
        purpose: "execute",
        runId: `run-${item.id}`,
        principalId: "odysseus",
        model: "model",
        billingMode: "subscription",
      }),
      dispatch: async (item: { id: string }) => void dispatched.push(item.id),
    });
    await runtime.tick();
    expect(dispatched, "OTHER_WORK_CLAIMED").toEqual(["work-aeolus"]);
    expect(columns()).toEqual(["projection_seq", "seq"]);
    // The published snapshot has no way to say something is missing, so it stays whole or refused.
    expect(() => f.store.snapshot()).toThrow(RowShapeError);
  });
});

test("a damaged abandoned arrival keeps its staging, and the next one is compensated", async () => {
  const f = setup();
  const { log, columns } = reports();
  const intake = createInboxIntake(f.db, f.root, log);
  cleanup.push(() => intake.close());
  const id = "00000000-0000-4000-8000-000000000003";
  mkdirSync(join(f.root, SHARE_STAGING_DIR, id), { recursive: true });
  for (const [key, staging] of [
    ["first", BLOB],
    ["second", id],
  ] as const)
    damage(
      f.db,
      `INSERT INTO inbox_intake_receipts
         (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state)
       VALUES (?, 'share', 'odysseus', ?, 'hash', 1, 1, 'preparing')`,
      staging,
      key,
    );
  await intake.recover();
  expect(readdirSync(join(f.root, SHARE_STAGING_DIR)), "NEXT_ARRIVAL_COMPENSATED").toEqual([]);
  expect(columns()).toEqual(["staging_id"]);
});

test("a damaged review attempt stays started, and recovery reaches the next one", async () => {
  const f = setup();
  const { log, columns } = reports();
  const review = createHygieneReview(f.db, {
    brain: {
      hygiene: async () => {
        throw new Error("Hygiene list reached");
      },
    } as unknown as BrainClient,
    log,
  });
  const effect = {
    kind: "hygiene",
    operation: "check",
    findingId: "loom",
    fingerprint: "a".repeat(64),
  };
  const attempt = f.db.query(
    `INSERT INTO hygiene_effect_attempts
       (id, item_id, principal_id, request_json, effect_json, wait_until, status)
     VALUES (?, ?, 'odysseus', '{}', ?, ?, 'started')`,
  );
  attempt.run("attempt-circe", "work-circe", JSON.stringify(effect), "unreadable");
  // This attempt is readable and its card is not.
  f.arrive("scylla");
  damage(f.db, "UPDATE inbox_items SET dedup_key = ? WHERE id = 'work-scylla'", BLOB);
  attempt.run(
    "attempt-scylla",
    "work-scylla",
    JSON.stringify({ ...effect, operation: "defer" }),
    null,
  );
  // Only damaged ones are started: recovery completes, and their cards stay busy.
  await review.recover();
  expect(columns()).toEqual(["wait_until", "dedup_key"]);
  attempt.run("attempt-aeolus", "work-aeolus", JSON.stringify(effect), null);
  await expect(review.recover(), "NEXT_ATTEMPT_REACHED").rejects.toThrow("Hygiene list reached");
  await expect(review.recover("work-circe"), "ASKED_FOR_BY_NAME").rejects.toBeInstanceOf(
    RowShapeError,
  );
  expect(f.db.query("SELECT DISTINCT status FROM hygiene_effect_attempts").all()).toEqual([
    { status: "started" },
  ]);
});

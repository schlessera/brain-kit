/**
 * What one damaged Activity row stops (`docs/decisions/sqlite-row-reads.md`).
 * Each test damages one column of a row the store wrote. A read of that record
 * refuses it by name, a list of independent records keeps the others and says
 * what it left out, and a total refuses rather than miss a record.
 */
import type { Database } from "bun:sqlite";
import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import { describe, expect, test } from "bun:test";
import { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";
import type { ActivityTurnLifecycle } from "@schlessera/brain-ui-sdk/protocol";

import { generateActivityDigest } from "../src/activity/digest";
import { googleWithheldCardMarks } from "../src/activity/google-call-marks";
import { GOOGLE_SPAN_RETENTION_MS, GOOGLE_TOOL_SPAN_NAMES } from "../src/activity/google-spans";
import { createActivityNotifier } from "../src/activity/notify";
import { createPushSender } from "../src/activity/push-sender";
import { runActivityQuery } from "../src/activity/query";
import { computeRuntimeStats } from "../src/activity/stats";
import { createActivityStore } from "../src/activity/store";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";

// Recent, because the queries read a window that ends now.
const NOW = Date.now() - 60_000;

function setup() {
  const db = createUiDb(":memory:");
  const records: LogRecord[] = [];
  const log = { emit: (record: LogRecord) => void records.push(record) } as unknown as Logger;
  const store = createActivityStore(db, { writer: "test", log });
  /** The columns the log says were damaged, in order. */
  const reported = () =>
    records
      .filter((record) => record.body === "damaged stored row left out")
      .map((record) => /column "(\w+)"/.exec(String(record.attributes?.error))?.[1]);
  return { db, store, log, reported };
}
type Store = ReturnType<typeof setup>["store"];

function start(store: Store, runId: string, over: { jobName?: string; at?: number } = {}) {
  store.startSpan({
    spanId: `${runId}:root`,
    runId,
    name: over.jobName ? `cron ${over.jobName}` : "invoke_agent",
    kind: over.jobName ? "cron" : "turn",
    origin: over.jobName ? "cron" : "session",
    ...(over.jobName ? { jobName: over.jobName } : { sessionId: runId }),
    startedAt: over.at ?? NOW,
  });
}
function finish(store: Store, runId: string, outcome: "success" | "error" = "success") {
  store.endSpan(`${runId}:root`, { outcome, endedAt: NOW + 1_000 });
  store.rollupRun(runId);
}
const damageSpan = (db: Database, runId: string, column = "input_tokens") =>
  db.query(`UPDATE activity_spans SET ${column} = 'unreadable' WHERE run_id = ?`).run(runId);
const damageRollup = (db: Database, runId: string) =>
  db.query("UPDATE activity_run_rollups SET cost_usd = 'unreadable' WHERE run_id = ?").run(runId);

describe("activity store", () => {
  test("a damaged span is refused alone and left out of the lists", () => {
    const { db, store, reported } = setup();
    for (const run of ["aeolus", "circe", "scylla"]) start(store, run);
    damageSpan(db, "circe");

    expect(() => store.getSpan("circe:root")).toThrow(RowShapeError);
    expect(() => store.snapshotRun("circe")).toThrow(
      'The span row\'s column "input_tokens" must be a number or null, but it is text.',
    );
    expect(store.getSpan("aeolus:root")?.runId).toBe("aeolus");
    const kept = ["aeolus", "scylla"];
    expect(
      store
        .openRootSpans()
        .map((s) => s.runId)
        .sort(),
    ).toEqual(kept);
    expect(
      store
        .findStuck(0, NOW + 1)
        .map((s) => s.runId)
        .sort(),
    ).toEqual(kept);
    // Read again and again while the row stays damaged; said once per shape.
    store.openRootSpans();
    expect(reported()).toEqual(["input_tokens"]);
    db.close();
  });

  test("a damaged Google span is reported and holds back no other past its retention", () => {
    const { db, store, reported } = setup();
    const old = NOW - GOOGLE_SPAN_RETENTION_MS - 1;
    start(store, "voyage", { at: old });
    for (const spanId of ["circe", "aeolus"])
      store.startSpan({
        spanId,
        runId: "voyage",
        parentSpanId: "voyage:root",
        name: GOOGLE_TOOL_SPAN_NAMES[0]!,
        kind: "tool",
        origin: "session",
        startedAt: old,
      });
    db.query(
      "UPDATE activity_spans SET span_id = CAST(span_id AS BLOB) WHERE span_id = 'circe'",
    ).run();
    const pruned = store.prune({
      now: NOW,
      digestFloorAt: 0,
      detailRetentionMs: GOOGLE_SPAN_RETENTION_MS * 9,
      hardCeilingMs: GOOGLE_SPAN_RETENTION_MS * 9,
    });
    expect(pruned.spansDeleted, "OTHER_GOOGLE_SPAN_PRUNED").toBe(1);
    expect(store.getSpan("aeolus")).toBeNull();
    expect(reported()).toEqual(["span_id"]);
    db.close();
  });

  test("the change feeds step over damaged changes instead of ending a page early", () => {
    const { db, store } = setup();
    const runs = ["aeolus", "circe", "scylla", "charybdis", "calypso"];
    for (const run of runs) start(store, run);
    damageSpan(db, "aeolus");
    damageSpan(db, "circe");
    // A page of two holds only damaged changes; the reader still reaches the rest.
    expect(store.changesSince(0, 2).map((c) => c.runId)).toEqual(["scylla", "charybdis"]);
    expect(store.allChangesSince!(0, 2).map((c) => c.runId)).toEqual(["scylla", "charybdis"]);
    expect(store.allChangesSince!(0).map((c) => c.runId)).toEqual(runs.slice(2));

    for (const run of runs) if (run !== "aeolus" && run !== "circe") finish(store, run);
    db.query("UPDATE activity_spans SET outcome = 'success' WHERE outcome IS NULL").run();
    expect(store.terminalRootChangesSince(0, 2).map((c) => c.span.runId)).toEqual([
      "scylla",
      "charybdis",
    ]);
    db.close();
  });

  test.each(["boot", "stale"] as const)(
    "the %s sweep closes every other run, and the damaged one whole once it is repaired",
    (sweep) => {
      const { db, store, log, reported } = setup();
      for (const run of ["aeolus", "circe", "scylla"]) {
        start(store, run);
        store.startSpan({
          spanId: `${run}:tool`,
          runId: run,
          parentSpanId: `${run}:root`,
          name: "execute_tool",
          kind: "tool",
          origin: "session",
          startedAt: NOW,
        });
      }
      db.query(
        "UPDATE activity_spans SET input_tokens = 7, cost_usd = 0.5 WHERE kind = 'turn'",
      ).run();
      // Another host's runs are the ones a stale sweep takes.
      const sweeper = sweep === "boot" ? store : createActivityStore(db, { writer: "other", log });
      const run = () =>
        sweep === "boot" ? sweeper.sweepOwnOrphans() : sweeper.sweepStale(0, NOW + 1_000);
      const spansOf = () =>
        db.query("SELECT * FROM activity_spans WHERE run_id = 'circe' ORDER BY span_id").all();
      const changes = () =>
        db.query("SELECT COUNT(*) AS n FROM activity_changes WHERE run_id = 'circe'").get();
      const rolledUp = () =>
        db
          .query("SELECT run_id, outcome, input_tokens FROM activity_run_rollups ORDER BY run_id")
          .all();
      const total = () =>
        db.query("SELECT SUM(input_tokens) AS tokens FROM activity_run_rollups").get();
      const closed = (run_id: string) => ({ run_id, outcome: "interrupted", input_tokens: 7 });

      damageSpan(db, "circe", "cache_read_tokens");
      const before = { spans: spansOf(), changes: changes() };
      expect(run()).toBe(4);
      expect(rolledUp()).toEqual([closed("aeolus"), closed("scylla")]);
      // Nothing of the damaged run's closing stays, however often it is tried.
      expect(run()).toBe(0);
      expect({ spans: spansOf(), changes: changes() }, "DAMAGED_RUN_OPEN_WHOLE").toEqual(before);
      expect(total()).toEqual({ tokens: 14 });

      db.query("UPDATE activity_spans SET cache_read_tokens = NULL WHERE run_id = 'circe'").run();
      expect(run(), "REPAIRED_RUN_SWEPT").toBe(2);
      expect(rolledUp()).toEqual([closed("aeolus"), closed("circe"), closed("scylla")]);
      expect(total()).toEqual({ tokens: 21 });
      expect(run()).toBe(0);
      expect(reported()).toEqual(["cache_read_tokens"]);
      db.close();
    },
  );

  test("the boot sweep still quarantines a lifecycle record that is not text", () => {
    const { db, store } = setup();
    db.query("INSERT INTO activity_turn_lifecycles VALUES (?, NULL, ?, NULL, ?)").run(
      "circe",
      NOW,
      new Uint8Array([0xff, 0x00]),
    );
    store.sweepOwnOrphans();
    expect(store.lifecycle("circe") as ActivityTurnLifecycle).toMatchObject({
      outcome: "interrupted",
      reason: "lifecycle_record_malformed",
    });
    db.close();
  });
});

test("the recent list keeps the other runs; the totals refuse", () => {
  const { db, store, log, reported } = setup();
  for (const run of ["aeolus", "circe"]) {
    start(store, run);
    finish(store, run);
  }
  damageRollup(db, "circe");
  // The owner's reader: every run on this host.
  const viewer = { principalId: "odysseus", sees: () => true };
  const query = (scope: "recent" | "rollups") =>
    runActivityQuery(db, store, { scope, hoursBack: 1 }, viewer, undefined, log);
  const recent = query("recent") as { finished: { runId: string }[] };
  expect(recent.finished.map((run) => run.runId)).toEqual(["aeolus"]);
  expect(reported()).toEqual(["cost_usd"]);

  expect(() => query("rollups")).toThrow(RowShapeError);
  expect(() => computeRuntimeStats(db, { days: 30, now: NOW + 2_000 })).toThrow(RowShapeError);
  expect(() => generateActivityDigest(db, NOW + 2_000)).toThrow(RowShapeError);
  expect(() => store.runRollup!("circe")).toThrow(RowShapeError);
  db.close();
});

describe("notifications", () => {
  test("a damaged item of one job never holds back another job's notice", () => {
    const { db, store, log, reported } = setup();
    const notifier = createActivityNotifier({ db, store, isWatched: () => false, log });
    const fail = (run: string, jobName: string, at: number) => {
      start(store, run, { jobName, at });
      finish(store, run, "error");
    };
    fail("sync-1", "sync", NOW);
    notifier.tick(NOW + 2_000);
    db.query("UPDATE notification_intents SET failures = 'unreadable'").run();
    expect(notifier.inbox()).toEqual([]);

    fail("sync-2", "sync", NOW + 100);
    fail("digest-1", "digest", NOW + 200);
    notifier.tick(NOW + 3_000);
    expect(notifier.inbox().map((item) => item.runId)).toEqual(["digest-1"]);
    expect(reported()).toEqual(["failures", "failures"]);
    // The batch is behind the cursor: the next tick does not start it over.
    const cursor = db
      .query("SELECT value FROM settings WHERE key = 'activity.notify.cursor'")
      .get() as { value: string };
    expect(Number(cursor.value)).toBe(store.latestChangeCursor());
    db.close();
  });

  test("a damaged subscription never keeps another device from its notice", async () => {
    const { db, store, log, reported } = setup();
    const notifier = createActivityNotifier({ db, store, isWatched: () => false, log });
    const sent: string[] = [];
    const sender = createPushSender(db, {
      log,
      send: async (subscription) => sent.push(subscription.endpoint),
    });
    const owner = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3_600,
    });
    for (const device of ["raft", "palace"])
      sender.subscribe(
        { endpoint: `https://push.example.test/${device}`, keys: { p256dh: "k", auth: "a" } },
        owner.id,
      );
    db.query(
      "UPDATE push_subscriptions SET last_used_at = 'unreadable' WHERE endpoint LIKE '%raft'",
    ).run();
    start(store, "sync-1", { jobName: "sync" });
    finish(store, "sync-1", "error");
    notifier.tick(NOW + 2_000);
    await sender.deliverPending(notifier);
    expect(sent).toEqual(["https://push.example.test/palace"]);
    expect(sender.subscriptions().map((row) => row.endpoint)).toEqual(sent);
    expect(reported()).toEqual(["last_used_at"]);
    db.close();
  });
});

test("a damaged Google call line is counted as unreadable", () => {
  const { db } = setup();
  db.exec("PRAGMA foreign_keys = OFF");
  const insert = db.query(`INSERT INTO governance_events
    (session_id, turn_id, at, kind, schema_version, actor, payload)
    VALUES ('ithaca', ?, ?, 'google_call', 1, 'interactive', ?)`);
  const line = (toolUseId: string) =>
    JSON.stringify({
      approvals: [{ toolUseId, answeredBy: "card", withheld: true, reason: "not_sent" }],
    });
  insert.run("turn-1", NOW, line("card-1"));
  insert.run(Buffer.from("turn-2"), NOW, line("card-2"));
  const { marks, unreadable } = googleWithheldCardMarks(db, "ithaca");
  expect(marks.map((mark) => mark.toolUseId)).toEqual(["card-1"]);
  expect(unreadable).toBe(1);
  db.close();
});

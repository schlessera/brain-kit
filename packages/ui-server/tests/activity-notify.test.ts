/**
 * Notification intents: at-least-once creation from terminal failures,
 * watched-suppression, tag dedupe, the failure-storm rate cap, the stuck
 * watchdog, and completion opt-in.
 */
import { describe, expect, test } from "bun:test";

import { createActivityStore, type ActivityStore } from "../src/activity/store";
import { createActivityNotifier, type ActivityNotifier } from "../src/activity/notify";
import { createUiDb } from "../src/db/client";
import { setSetting } from "../src/db/settings";

function setup(options?: { watched?: boolean }): {
  db: ReturnType<typeof createUiDb>;
  store: ActivityStore;
  notifier: ActivityNotifier;
} {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "test" });
  const notifier = createActivityNotifier({
    db,
    store,
    isWatched: () => options?.watched ?? false,
  });
  return { db, store, notifier };
}

function failCron(
  store: ActivityStore,
  runId: string,
  jobName = "sync",
  startedAt?: number,
  outcome: "error" | "success" = "error",
) {
  store.startSpan({
    spanId: `${runId}:root`,
    runId,
    name: `cron ${jobName}`,
    kind: "cron",
    origin: "cron",
    jobName,
    ...(startedAt === undefined ? {} : { startedAt }),
  });
  store.endSpan(`${runId}:root`, {
    outcome,
    reason: outcome === "error" ? "remote: Invalid username or token" : undefined,
  });
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("activity notifier", () => {
  test("replays offline failures and never resurrects acknowledged intents on restart", () => {
    const { db, store, notifier } = setup();
    try {
      failCron(store, "before-tick", "first");
      const restarted = createActivityNotifier({ db, store, isWatched: () => false });
      restarted.tick();
      expect(restarted.inbox().map((i) => i.runId)).toEqual(["before-tick"]);
      restarted.acknowledgeAll();
      failCron(store, "offline", "second");
      const next = createActivityNotifier({ db, store, isWatched: () => false });
      next.tick();
      notifier.tick(); // An older instance also reads the persisted checkpoint.
      expect(next.inbox().map((i) => i.runId)).toEqual(["offline"]);
      db.query("DELETE FROM settings WHERE key = 'activity.notify.cursor'").run();
      next.tick(); // First upgrade replay with existing acknowledged intents.
      expect(next.inbox().map((i) => i.runId)).toEqual(["offline"]);
    } finally {
      db.close();
    }
  });

  test("commits notification batches and their cursor atomically", () => {
    const { db, store, notifier } = setup();
    try {
      failCron(store, "first", "first");
      failCron(store, "second", "second");
      db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON notification_intents
        WHEN NEW.run_id = 'second' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      notifier.tick();
      expect(notifier.inbox()).toHaveLength(0);
      expect(
        db.query("SELECT value FROM settings WHERE key = 'activity.notify.cursor'").get(),
      ).toBeNull();
      db.exec("DROP TRIGGER fail_second");
      notifier.tick();
      expect(notifier.inbox()).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("drains more than one replay batch without losing failures", () => {
    const { db, store } = setup();
    try {
      for (let i = 0; i < 510; i++) failCron(store, `run-${i}`, `job-${i}`);
      const notifier = createActivityNotifier({ db, store, isWatched: () => false });
      for (let i = 0; i < 5; i++) notifier.tick();
      expect(notifier.inbox(1000)).toHaveLength(510);
    } finally {
      db.close();
    }
  });

  test("an unwatched failure becomes a pending intent, delivered at-least-once", () => {
    const { store, notifier } = setup();
    failCron(store, "run-1");
    notifier.tick();

    const inbox = notifier.inbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.kind).toBe("failure");
    expect(inbox[0]!.status).toBe("pending");
    expect(inbox[0]!.title).toContain("sync");
    // Payload minimization: no stderr text in the notification body.
    expect(inbox[0]!.body).not.toContain("boom");

    // "Server died before sending": a NEW notifier over the same DB still
    // sees the pending intent — the sweep is just reading it.
    expect(notifier.pending()).toHaveLength(1);
  });

  test("a watched failure is suppressed for delivery but stays in the inbox", () => {
    const { store, notifier } = setup({ watched: true });
    failCron(store, "run-1");
    notifier.tick();
    const inbox = notifier.inbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.status).toBe("suppressed");
    expect(notifier.pending()).toHaveLength(0);
  });

  test("repeated failures of one job update its one item, which acknowledgement hides", () => {
    const { store, notifier } = setup();
    failCron(store, "run-1");
    notifier.tick();
    failCron(store, "run-2");
    failCron(store, "run-3");
    notifier.tick();
    expect(notifier.inbox()).toHaveLength(1);

    // Acknowledged: the same failure again stays out of the inbox (#5699).
    notifier.acknowledge(notifier.inbox()[0]!.id);
    failCron(store, "run-4");
    notifier.tick();
    expect(notifier.inbox()).toHaveLength(0);
    expect(notifier.pending()).toHaveLength(0);
  });

  test("a delivered, unacknowledged job failure raises again at its third failure (#3354, #5699)", () => {
    const { db, store, notifier } = setup();
    try {
      const day1 = Date.now() - 4 * DAY;
      failCron(store, "day-1", "sync", day1);
      notifier.tick(day1 + 60_000);
      const first = notifier.inbox();
      expect(first).toHaveLength(1);
      expect(first[0]!.body).toBe(
        "Failed once. Activity keeps 7 days of detail, so older failures may be missing. Open to see the run.",
      );
      // Delivered by push, never acknowledged in Activity.
      notifier.markDelivered(first[0]!.id, "sent");

      // The second failure updates the item in place and is no push.
      failCron(store, "day-2", "sync", day1 + DAY);
      notifier.tick(day1 + DAY + 60_000);
      expect(notifier.inbox().map((i) => [i.id, i.runId])).toEqual([[first[0]!.id, "day-2"]]);
      expect(notifier.pending()).toHaveLength(0);

      // The third raises it again: the same item, queued for delivery.
      failCron(store, "day-3", "sync", day1 + 2 * DAY);
      notifier.tick(day1 + 2 * DAY + 60_000);
      const inbox = notifier.inbox();
      expect(notifier.pending().map((i) => i.id)).toEqual([first[0]!.id]);
      expect(inbox[0]!.title).toBe("sync failed");
      // No cron_runs history here: the span streak, which says how far it sees.
      expect(inbox[0]!.body).toBe(
        "Failed 3 times in a row over 2 days. Activity keeps 7 days of detail, so older failures may be missing. Open to see the run.",
      );
      expect(inbox[0]!.body).not.toContain("token");
      expect(
        db.query("SELECT COUNT(*) AS n FROM notification_intents").get() as {
          n: number;
        },
      ).toEqual({ n: 1 });

      // A success ends the streak; the next failure starts a new item.
      failCron(store, "ok", "sync", day1 + 2 * DAY + HOUR, "success");
      failCron(store, "after-ok", "sync", day1 + 3 * DAY);
      notifier.tick(day1 + 3 * DAY + 60_000);
      expect(notifier.inbox()[0]!.runId).toBe("after-ok");
      expect(notifier.inbox()[0]!.body).toBe(
        "Failed once. Activity keeps 7 days of detail, so older failures may be missing. Open to see the run.",
      );
      expect(notifier.inbox()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("a session's failures keep the quiet window: a later one supersedes the live intent (#3354)", () => {
    const { db, store, notifier } = setup();
    try {
      const day1 = Date.now() - 3 * DAY;
      const fail = (runId: string, at: number) => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "invoke_agent",
          kind: "turn",
          origin: "session",
          sessionId: "voyage",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, {
          outcome: "error",
          endedAt: at + 1000,
        });
      };
      fail("turn-1", day1);
      notifier.tick(day1 + 60_000);
      notifier.markDelivered(notifier.inbox()[0]!.id, "sent");
      fail("turn-2", day1 + HOUR);
      notifier.tick(day1 + HOUR + 60_000);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["turn-1"]);
      fail("turn-3", day1 + DAY);
      notifier.tick(day1 + DAY + 60_000);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["turn-3"]);
      expect(notifier.pending().map((i) => i.runId)).toEqual(["turn-3"]);
      expect(
        db.query("SELECT run_id, acknowledged FROM notification_intents ORDER BY id").all(),
      ).toEqual([
        { run_id: "turn-1", acknowledged: 1 },
        { run_id: "turn-3", acknowledged: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  test("a watched repeat outside the window is still created suppressed", () => {
    const { db, store, notifier } = setup({ watched: true });
    try {
      const day1 = Date.now() - 2 * DAY;
      failCron(store, "day-1", "sync", day1);
      notifier.tick(day1 + 60_000);
      failCron(store, "day-2", "sync", day1 + DAY);
      notifier.tick(day1 + DAY + 60_000);
      const inbox = notifier.inbox();
      expect(inbox.map((i) => [i.runId, i.status])).toEqual([["day-2", "suppressed"]]);
      expect(notifier.pending()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("the global rate cap suppresses a failure storm", () => {
    const { store, notifier } = setup();
    for (let i = 0; i < 30; i++) {
      failCron(store, `run-${i}`, `job-${i}`); // distinct tags
    }
    notifier.tick();
    const all = notifier.inbox();
    expect(all.length).toBe(30);
    // The cap is exact: the first 20 creations pass, the rest suppress.
    const pending = all.filter((i) => i.status === "pending");
    const suppressed = all.filter((i) => i.status === "suppressed");
    expect(pending.length).toBe(20);
    expect(suppressed.length).toBe(10);
  });

  test("an acknowledged (dismissed) intent is never pushed later", () => {
    const { store, notifier } = setup();
    failCron(store, "run-1");
    notifier.tick();
    expect(notifier.pending()).toHaveLength(1);
    notifier.acknowledge(notifier.inbox()[0]!.id);
    expect(notifier.pending()).toHaveLength(0);
  });

  test("pruneAcknowledged deletes only old acknowledged intents", () => {
    const { db, store, notifier } = setup();
    const at = Date.now() - 2 * HOUR;
    failCron(store, "run-1", "sync", at);
    failCron(store, "run-2", "other", at);
    failCron(store, "young-acknowledged", "young", at);
    notifier.tick();
    // A job's item is settled history once its job succeeds (#5699); an
    // acknowledged item whose outage is still open is never pruned.
    failCron(store, "sync-ok", "sync", at + HOUR, "success");
    failCron(store, "young-ok", "young", at + HOUR, "success");
    notifier.tick();
    // Age both old rows past the cutoff; only the settled row may be pruned.
    db.query(
      "UPDATE notification_intents SET updated_at = ? WHERE run_id != 'young-acknowledged'",
    ).run(Date.now() - 31 * 24 * 60 * 60 * 1000);
    expect(notifier.pruneAcknowledged(30 * 24 * 60 * 60 * 1000)).toBe(1);
    // The unacknowledged intent survives regardless of age.
    expect(notifier.inbox()).toHaveLength(1);
    expect(
      db
        .query("SELECT acknowledged FROM notification_intents WHERE run_id = 'young-acknowledged'")
        .get(),
    ).toEqual({ acknowledged: 1 });
  });

  test("interrupted runs notify too; successes do not by default", () => {
    const { store, notifier } = setup();
    store.startSpan({
      spanId: "a:root",
      runId: "a",
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
    });
    store.endSpan("a:root", { outcome: "success" });
    store.startSpan({
      spanId: "b:root",
      runId: "b",
      name: "cron maintain",
      kind: "cron",
      origin: "cron",
      jobName: "maintain",
    });
    store.endSpan("b:root", { outcome: "interrupted", reason: "writer went silent" });
    notifier.tick();
    const inbox = notifier.inbox();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.title).toContain("maintain");
  });

  test("completion notifications are per-job opt-in", () => {
    const { db, store, notifier } = setup();
    setSetting(db, "activity.notify.completions", ["sync"]);
    store.startSpan({
      spanId: "a:root",
      runId: "a",
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
    });
    store.endSpan("a:root", { outcome: "success" });
    notifier.tick();
    expect(notifier.inbox().map((i) => i.kind)).toEqual(["completion"]);
  });

  test("a pill label run never pages, and never swallows its session's next turn failure (#1083)", () => {
    const { db, store, notifier } = setup();
    setSetting(db, "activity.watchdog.thresholdMs", 10 * 60 * 1000);
    const root = (runId: string, name: string, startedAt?: number) =>
      store.startSpan({
        spanId: `${runId}:root`,
        runId,
        name,
        kind: "turn",
        origin: "session",
        sessionId: "sess-ithaca",
        startedAt,
      });
    root("label-failed", "pill label");
    store.endSpan("label-failed:root", { outcome: "error", reason: "vendor unavailable" });
    root("label-stalled", "pill label", Date.now() - 20 * 60 * 1000);
    notifier.tick();
    expect(notifier.inbox()).toEqual([]);

    root("turn-failed", "invoke_agent");
    store.endSpan("turn-failed:root", { outcome: "error", reason: "boom" });
    notifier.tick();
    expect(notifier.inbox().map((i) => [i.runId, i.kind])).toEqual([["turn-failed", "failure"]]);
  });

  test("the watchdog flags an over-threshold live run once, without closing it", () => {
    const { db, store, notifier } = setup();
    setSetting(db, "activity.watchdog.thresholdMs", 10 * 60 * 1000);
    store.startSpan({
      spanId: "slow:root",
      runId: "slow",
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
      startedAt: Date.now() - 20 * 60 * 1000,
    });
    notifier.tick();
    notifier.tick();
    const inbox = notifier.inbox();
    expect(inbox.filter((i) => i.kind === "stuck")).toHaveLength(1);
    expect(store.getSpan("slow:root")!.outcome).toBeNull();
  });

  test("the watchdog forgets a flagged run once it ends, and remembers one still stuck (#5263)", () => {
    const { db, store, notifier } = setup();
    setSetting(db, "activity.watchdog.thresholdMs", 10 * 60 * 1000);
    const startedAt = Date.now() - 20 * 60 * 1000;
    const stuckRun = (runId: string) =>
      store.startSpan({
        spanId: `${runId}:root`,
        runId,
        name: "cron sync",
        kind: "cron",
        origin: "cron",
        jobName: "sync",
        startedAt,
      });
    stuckRun("voyage");
    for (let i = 0; i < 64; i++) {
      stuckRun(`island-${i}`);
      notifier.tick();
      store.endSpan(`island-${i}:root`, { outcome: "success" });
      notifier.tick();
    }
    expect(notifier.flaggedStuckRuns?.(), "ENDED_STUCK_RUNS_ARE_FORGOTTEN").toBe(1);
    notifier.tick();
    const stuck = notifier.inbox(200).filter((i) => i.kind === "stuck");
    expect(
      stuck.filter((i) => i.runId === "voyage"),
      "A_STILL_STUCK_RUN_IS_FLAGGED_ONCE",
    ).toHaveLength(1);
    expect(stuck).toHaveLength(65);
  });

  test("a per-job watchdog override below the default threshold still fires", () => {
    const { db, store, notifier } = setup();
    setSetting(db, "activity.watchdog.thresholdMs", 45 * 60 * 1000);
    setSetting(db, "activity.watchdog.perJobMs", { sync: 5 * 60 * 1000 });
    const startedAt = Date.now() - 10 * 60 * 1000;
    // Over the override, under the default. The scan must use the smallest
    // effective threshold or this candidate is filtered before the per-job
    // check ever sees it.
    store.startSpan({
      spanId: "sync:root",
      runId: "sync-run",
      name: "cron sync",
      kind: "cron",
      origin: "cron",
      jobName: "sync",
      startedAt,
    });
    // Same age, no override: the default threshold still governs it.
    store.startSpan({
      spanId: "scrape:root",
      runId: "scrape-run",
      name: "cron scrape",
      kind: "cron",
      origin: "cron",
      jobName: "scrape",
      startedAt,
    });
    notifier.tick();
    const stuck = notifier.inbox().filter((i) => i.kind === "stuck");
    expect(stuck).toHaveLength(1);
    expect(stuck[0]!.runId).toBe("sync-run");
  });

  test("a send_failed intent is retried after backoff until the attempt budget is spent", () => {
    const { db, store, notifier } = setup();
    failCron(store, "run-1");
    notifier.tick();
    const intent = notifier.pending()[0]!;

    const age = () =>
      db
        .query("UPDATE notification_intents SET updated_at = ? WHERE id = ?")
        .run(Date.now() - 6 * 60 * 1000, intent.id);

    for (let attempt = 1; attempt <= 3; attempt++) {
      notifier.markDelivered(intent.id, "send_failed");
      // Inside the backoff window the intent is not re-offered.
      expect(notifier.pending()).toHaveLength(0);
      age();
      // After the backoff it is offered again — until the budget is spent.
      expect(notifier.pending()).toHaveLength(attempt < 3 ? 1 : 0);
    }

    // The inbox — the guaranteed tier — still holds it regardless.
    expect(notifier.inbox()).toHaveLength(1);
  });

  test("a sent intent never re-enters the delivery queue", () => {
    const { db, store, notifier } = setup();
    failCron(store, "run-1");
    notifier.tick();
    const intent = notifier.pending()[0]!;
    notifier.markDelivered(intent.id, "sent");
    db.query("UPDATE notification_intents SET updated_at = ? WHERE id = ?").run(
      Date.now() - 6 * 60 * 1000,
      intent.id,
    );
    expect(notifier.pending()).toHaveLength(0);
  });
});

/**
 * A missed scheduled job's inbox item (#5714): one durable item per job under
 * `missed:<job>`, raised by the notifier's schedule check (every 15 minutes),
 * pushed on #5699's cadence (created, the third missed due time unless
 * acknowledged, then weekly) and cleared when the job next starts. Pushes
 * are counted through the push-sender double, never by rows.
 */
import { describe, expect, test } from "bun:test";

import { createActivityNotifier } from "../src/activity/notify";
import { createPushSender } from "../src/activity/push-sender";
import { createActivityStore } from "../src/activity/store";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";

const MINUTE = 60 * 1000;
/** July 2026, UTC. */
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 6, day, hour, minute);
/** What the cron wrapper recorded on the job's last run: never pushed. */
const LAST_ERROR = "exit code 2; stderr tail: token=sk-ant-oat01-polyphemus the loom is unstrung";

type Db = ReturnType<typeof createUiDb>;

function setup() {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "test" });
  // One controlled clock for the ticks and for what the inbox and the push
  // queue confirm: the last tick's time.
  let clock = 0;
  const now = () => clock;
  const raw = createActivityNotifier({ db, store, isWatched: () => false, now });
  const notifier: typeof raw = {
    ...raw,
    tick(at) {
      clock = at ?? clock;
      return raw.tick(at);
    },
  };
  const pushes: Array<{
    title: string;
    body: string;
    tag: string;
    url: string;
  }> = [];
  const sender = createPushSender(db, {
    send: async (_sub, payload) => {
      pushes.push(JSON.parse(payload));
    },
  });
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope",
    ttlSeconds: 3600,
  });
  sender.subscribe(
    {
      endpoint: "https://push.example.test/ithaca",
      keys: { p256dh: "p".repeat(20), auth: "a".repeat(10) },
    },
    owner.id,
  );
  /** One tick at `now`, then one delivery pass: what the server's loop does. */
  async function tick(now: number) {
    await notifier.tick(now);
    await sender.deliverPending(notifier);
  }
  return { db, notifier, sender, pushes, tick, now };
}

function emitted(db: Db, jobs: Array<[string, string]>, emittedAt: number) {
  db.query("DELETE FROM cron_expected_jobs").run();
  for (const [name, schedule] of jobs)
    db.query(
      "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES (?, ?, 'UTC', ?)",
    ).run(name, schedule, emittedAt);
}

function ran(db: Db, job: string, startedAt: number, status = "success", error?: string) {
  db.query(
    "INSERT INTO cron_runs (job_name, started_at, finished_at, status, error_message) VALUES (?, ?, ?, ?, ?)",
  ).run(job, startedAt, startedAt + MINUTE, status, error ?? null);
}

function items(db: Db, job: string) {
  return db
    .query(
      `SELECT kind, run_id, acknowledged, failures, first_failed_at, resolved_at
       FROM notification_intents WHERE tag = ? ORDER BY id`,
    )
    .all(`missed:${job}`) as Array<{
    kind: string;
    run_id: string;
    acknowledged: number;
    failures: number;
    first_failed_at: number;
    resolved_at: number | null;
  }>;
}

/** A daily job last run on the 7th, failing, then never again. */
function stalled() {
  const t = setup();
  emitted(t.db, [["argos-watch", "0 2 * * *"]], at(1, 0));
  ran(t.db, "argos-watch", at(7, 2), "error", LAST_ERROR);
  return t;
}

describe("a missed scheduled job's inbox item", () => {
  test("raises one item and one push naming the job, never the error text", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await tick(at(8, 10));
    expect(items(db, "argos-watch")).toEqual([]);
    expect(pushes).toEqual([]);

    await tick(at(9, 3));
    expect(items(db, "argos-watch")).toEqual([
      {
        kind: "failure",
        run_id: "missed:argos-watch",
        acknowledged: 0,
        failures: 2,
        first_failed_at: at(8, 2),
        resolved_at: null,
      },
    ]);
    expect(pushes).toEqual([
      {
        title: "argos-watch missed its schedule",
        body: "No run started for 2 due times in a row over 1 day. Open to see it.",
        tag: "brain-activity:missed:argos-watch",
        url: "/#/activity/missed%3Aargos-watch",
      },
    ]);
    for (const push of pushes) expect(JSON.stringify(push)).not.toContain("loom");
    const [item] = notifier.inbox();
    expect(item).toMatchObject({
      title: "argos-watch missed its schedule",
      body:
        'Scheduled "0 2 * * *" (UTC). No run has started since the one due 2026-07-08 02:00; ' +
        "2 due times have passed. Open to see it.",
      firstFailedAt: at(8, 2),
      failures: 2,
      version: 1,
    });
    expect(item!.lastError).toBeUndefined();

    // The next checks find nothing new: still one item, no second push.
    await tick(at(9, 3, 15));
    await tick(at(9, 4));
    expect(items(db, "argos-watch")).toHaveLength(1);
    expect(pushes).toHaveLength(1);
  });

  test("pushes again at the third missed due time, then weekly", async () => {
    const { db, pushes, tick } = stalled();
    await tick(at(9, 3));
    await tick(at(10, 3));
    expect(pushes).toHaveLength(2);
    expect(items(db, "argos-watch")).toMatchObject([{ failures: 3, first_failed_at: at(8, 2) }]);
    for (let day = 11; day <= 16; day++) await tick(at(day, 3));
    expect(pushes).toHaveLength(2);
    // A week after the due time that last pushed (the 10th).
    await tick(at(17, 3));
    expect(pushes).toHaveLength(3);
    expect(pushes[2]!.body).toBe(
      "No run started for 10 due times in a row over 9 days. Open to see it.",
    );
    expect(items(db, "argos-watch")).toHaveLength(1);
  });

  test("an acknowledged item holds back the escalation; the weekly reminder brings it back", async () => {
    const { notifier, pushes, tick } = stalled();
    await tick(at(9, 3));
    const [item] = notifier.inbox();
    expect(await notifier.acknowledge(item!.id, item!.version)).toBe(true);
    for (let day = 10; day <= 15; day++) await tick(at(day, 3));
    expect(pushes).toHaveLength(1);
    expect(notifier.inbox()).toEqual([]);
    await tick(at(16, 3));
    expect(pushes).toHaveLength(2);
    expect(notifier.inbox()).toHaveLength(1);
  });

  test("clears as soon as the job next starts, between schedule checks", async () => {
    const { db, notifier, tick } = stalled();
    await tick(at(9, 3));
    expect(notifier.inbox()).toHaveLength(1);
    ran(db, "argos-watch", at(9, 3, 5), "running");
    await tick(at(9, 3, 6));
    expect(items(db, "argos-watch")).toMatchObject([{ acknowledged: 1, resolved_at: at(9, 3, 6) }]);
    expect(notifier.inbox()).toEqual([]);
  });

  test("a job no longer emitted resolves its item, and is never raised", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await tick(at(9, 3));
    emitted(db, [["sync", "0 2 * * *"]], at(9, 3, 20));
    await tick(at(9, 3, 30));
    expect(items(db, "argos-watch")).toMatchObject([{ resolved_at: at(9, 3, 30) }]);
    await tick(at(20, 3));
    expect(items(db, "argos-watch")).toHaveLength(1);
    expect(notifier.inbox().map((intent) => intent.tag)).toEqual(["missed:sync"]);
    expect(pushes.map((push) => push.title)).toEqual([
      "argos-watch missed its schedule",
      "sync missed its schedule",
    ]);
  });

  test("a job re-emitted with a schedule that cannot be checked resolves its item and its queued push", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await notifier.tick(at(9, 3));
    expect(notifier.pending()).toHaveLength(1);
    emitted(db, [["argos-watch", "5/10 * * * *"]], at(9, 3, 20));
    await tick(at(9, 3, 30));
    expect(items(db, "argos-watch")).toMatchObject([{ resolved_at: at(9, 3, 30) }]);
    expect(notifier.inbox()).toEqual([]);
    expect(pushes).toEqual([]);
  });

  test("while checking is unavailable no missed item is shown or pushed, and nothing is resolved", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await notifier.tick(at(9, 3));
    expect(notifier.pending()).toHaveLength(1);
    // A later emit recorded its module discovery but could not replace the job set.
    ran(db, "modules", at(9, 3, 20));
    await tick(at(9, 3, 30));
    expect(items(db, "argos-watch")).toMatchObject([{ acknowledged: 0, resolved_at: null }]);
    expect(notifier.inbox()).toEqual([]);
    expect(pushes).toEqual([]);
    // With no record at all, nothing is raised either.
    db.query("DELETE FROM cron_expected_jobs").run();
    await tick(at(20, 3));
    expect(items(db, "argos-watch")).toHaveLength(1);
    expect(notifier.inbox()).toEqual([]);
    expect(pushes).toEqual([]);
  });

  test("a check that cannot run hides missed items; the same outage comes back as it was", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await tick(at(9, 3));
    const [item] = notifier.inbox();
    await notifier.acknowledge(item!.id, item!.version);
    // An emit time no date can hold: the evaluation throws.
    db.query("UPDATE cron_expected_jobs SET emitted_at = ?").run(9e15);
    await tick(at(9, 3, 1));
    expect(items(db, "argos-watch")).toMatchObject([{ acknowledged: 1, resolved_at: null }]);
    // The record is readable again: one item, still dismissed, no new push.
    db.query("UPDATE cron_expected_jobs SET emitted_at = ?").run(at(1, 0));
    await tick(at(9, 3, 2));
    await tick(at(9, 3, 20));
    expect(items(db, "argos-watch")).toMatchObject([{ acknowledged: 1, resolved_at: null }]);
    expect(notifier.inbox()).toEqual([]);
    expect(pushes).toHaveLength(1);
  });

  test("dismiss all leaves a missed item the inbox hides meanwhile", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await notifier.tick(at(9, 3));
    db.query(
      `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
       VALUES ('run-ithaca', 'completion', 'completion:ithaca', 'ithaca completed', 'Open to see the run.', 'suppressed', 0, ?, ?)`,
    ).run(at(9, 3), at(9, 3));
    // Stale: hidden while checking is unavailable.
    ran(db, "modules", at(9, 3, 1));
    expect(notifier.inbox().map((intent) => intent.tag)).toEqual(["completion:ithaca"]);
    expect(await notifier.acknowledgeAll()).toBe(1);
    expect(items(db, "argos-watch")).toMatchObject([{ acknowledged: 0, resolved_at: null }]);
    // The record catches up: the outage is shown and pushed.
    emitted(db, [["argos-watch", "0 2 * * *"]], at(1, 0));
    db.query("UPDATE cron_runs SET started_at = ? WHERE job_name = 'modules'").run(
      at(1, 0) - MINUTE,
    );
    await tick(at(9, 3, 2));
    expect(notifier.inbox().map((intent) => intent.tag)).toEqual(["missed:argos-watch"]);
    expect(pushes).toHaveLength(1);
  });

  test("missed items the current check does not confirm never shorten the list (#6883)", async () => {
    const { db, notifier, tick } = setup();
    emitted(
      db,
      [
        ["argos-watch", "0 2 * * *"],
        ["sync", "0 3 * * *"],
      ],
      at(1, 0),
    );
    await tick(at(3, 4));
    const older = db.query(
      `INSERT INTO notification_intents (run_id, kind, tag, title, body, created_at, updated_at)
       VALUES (?1, 'completion', ?1, 'Voyage', 'Done.', ?2, ?2)`,
    );
    older.run("missed", at(1, 1)); // Tags either side of the missed jobs' own.
    older.run("missed;", at(1, 2));
    // The emit record is gone, so neither missed item is confirmed.
    emitted(db, [], at(3, 5));
    expect(
      notifier.inbox(2).map((intent) => intent.tag),
      "HIDDEN_ITEMS_LEAVE_ROOM",
    ).toEqual(["missed;", "missed"]);
  });

  test("a job whose own history cannot be read never hides another job's item", async () => {
    const { db, notifier, tick } = setup();
    emitted(
      db,
      [
        ["argos-watch", "0 2 * * *"],
        ["sync", "0 3 * * *"],
      ],
      at(1, 0),
    );
    await tick(at(3, 4));
    expect(
      notifier
        .inbox()
        .map((intent) => intent.tag)
        .sort(),
    ).toEqual(["missed:argos-watch", "missed:sync"]);
    // A start time no date can hold: argos-watch cannot be evaluated.
    ran(db, "argos-watch", 9e15);
    await tick(at(4, 4));
    expect(notifier.inbox().map((intent) => intent.tag)).toEqual(["missed:sync"]);
  });

  test("an unreadable record never holds back other pushes", async () => {
    const { db, notifier, sender, pushes } = stalled();
    await notifier.tick(at(9, 3));
    db.query(
      `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
       VALUES ('run-ithaca', 'completion', 'completion:ithaca', 'ithaca completed', 'Open to see the run.', 'pending', 0, ?, ?)`,
    ).run(at(9, 3), at(9, 3));
    db.exec("DROP TABLE cron_expected_jobs");
    expect(notifier.pending().map((intent) => intent.tag)).toEqual(["completion:ithaca"]);
    await sender.deliverPending(notifier);
    expect(pushes.map((push) => push.title)).toEqual(["ithaca completed"]);
  });

  test("a queued push is dropped once the job starts, leaves the record or is re-emitted, before any check", async () => {
    const { db, notifier, sender, pushes } = stalled();
    await notifier.tick(at(9, 3));
    ran(db, "argos-watch", at(9, 3, 1), "running");
    await sender.deliverPending(notifier);
    expect(pushes).toEqual([]);

    const removed = stalled();
    await removed.notifier.tick(at(9, 3));
    emitted(removed.db, [["sync", "0 2 * * *"]], at(9, 3, 1));
    await removed.sender.deliverPending(removed.notifier);
    expect(removed.pushes).toEqual([]);

    // Re-emitted on a restart: still expected, but on schedule from the new emit time.
    const reset = stalled();
    await reset.notifier.tick(at(9, 3));
    emitted(reset.db, [["argos-watch", "0 2 * * *"]], at(9, 3, 1));
    await reset.sender.deliverPending(reset.notifier);
    expect(reset.pushes).toEqual([]);
  });

  test("a new crontab emit is checked on the next tick, not 15 minutes later", async () => {
    const { db, notifier, tick } = stalled();
    await tick(at(9, 3));
    emitted(db, [["sync", "0 2 * * *"]], at(9, 3, 1));
    await tick(at(9, 3, 2));
    expect(items(db, "argos-watch")).toMatchObject([{ resolved_at: at(9, 3, 2) }]);
    expect(notifier.inbox()).toEqual([]);
  });

  test("an outage after a restart is a new item, even when no check ran in between", async () => {
    const { db, notifier, pushes, tick } = stalled();
    await tick(at(9, 3));
    const [item] = notifier.inbox();
    await notifier.acknowledge(item!.id, item!.version);
    // A restart on the 10th; the server's next check comes two due times later.
    emitted(db, [["argos-watch", "0 2 * * *"]], at(10, 1));
    const fresh = createActivityNotifier({
      db,
      store: createActivityStore(db, { writer: "test" }),
      isWatched: () => false,
    });
    await fresh.tick(at(11, 3));
    expect(items(db, "argos-watch")).toMatchObject([
      { acknowledged: 1, resolved_at: at(11, 3) },
      { acknowledged: 0, resolved_at: null, first_failed_at: at(10, 2), failures: 2 },
    ]);
    await tick(at(11, 3, 1));
    expect(pushes).toHaveLength(2);
  });

  test("the inbox and the push queue confirm on the notifier's clock, not the wall clock", async () => {
    const { db, notifier, pushes, tick } = setup();
    // Far past any machine's date: confirmation must not read the wall clock.
    const later = (day: number, hour: number) => Date.UTC(2099, 6, day, hour);
    emitted(db, [["argos-watch", "0 2 * * *"]], later(1, 0));
    await tick(later(3, 3));
    expect(notifier.inbox().map((intent) => intent.tag)).toEqual(["missed:argos-watch"]);
    expect(pushes).toHaveLength(1);
  });

  test("a failing job's item and a missed job's item never resolve each other", async () => {
    const { db, tick } = setup();
    // `missed:jobs-scrape` read as a failure tag would name `obs-scrape`.
    emitted(db, [["jobs-scrape", "0 2 * * *"]], at(1, 0));
    await tick(at(3, 3));
    expect(items(db, "jobs-scrape")).toMatchObject([{ resolved_at: null }]);
    ran(db, "obs-scrape", at(3, 4));
    await tick(at(3, 4, 1));
    expect(items(db, "jobs-scrape")).toMatchObject([{ resolved_at: null }]);
  });
});

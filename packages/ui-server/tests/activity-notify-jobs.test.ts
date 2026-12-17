/**
 * A scheduled job's failure item (#5699): one durable item per failing job,
 * its streak read from `cron_runs` rather than pruned activity, the redacted
 * error tail for the authenticated inbox, and the escalating push cadence —
 * first failure, a changed error signature (at most daily), the third
 * failure, then weekly. Pushes are counted through the push-sender double,
 * never by rows.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { createActivityNotifier, errorSignature } from "../src/activity/notify";
import { createPushSender } from "../src/activity/push-sender";
import { createActivityStore, type ActivityStore } from "../src/activity/store";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** A fixed origin far enough back that every simulated run is in the past. */
const T0 = Date.UTC(2026, 5, 1);

type Db = ReturnType<typeof createUiDb>;

function setup(options?: { watched?: () => boolean }) {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "test" });
  const notifier = createActivityNotifier({
    db,
    store,
    isWatched: () => options?.watched?.() ?? false,
  });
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
  return { db, store, notifier, sender, pushes, tick };
}

/** A run recorded the way the cron wrapper records it: `cron_runs` and its root span. */
function run(
  db: Db,
  store: ActivityStore,
  job: string,
  at: number,
  options: {
    status?: "error" | "success" | "running";
    error?: string;
    span?: boolean;
    outcome?: "error" | "success" | "interrupted";
    /** How long after its `cron_runs` row the wrapper opened the span. */
    spanDelay?: number;
  } = {},
) {
  const status = options.status ?? "error";
  const error =
    status === "error" ? (options.error ?? "exit code 2; stderr tail: the loom is unstrung") : null;
  db.query(
    "INSERT INTO cron_runs (job_name, started_at, finished_at, status, error_message) VALUES (?, ?, ?, ?, ?)",
  ).run(job, at, status === "running" ? null : at + 1000, status, error);
  if (options.span === false) return `cron-${job}-${at}`;
  const runId = `cron-${job}-${at}`;
  store.startSpan({
    spanId: `${runId}:root`,
    runId,
    name: `cron ${job}`,
    kind: "cron",
    origin: "cron",
    jobName: job,
    startedAt: at + (options.spanDelay ?? 0),
  });
  const outcome = options.outcome ?? (status === "success" ? "success" : "error");
  store.endSpan(`${runId}:root`, {
    outcome,
    ...(error ? { reason: error } : {}),
    endedAt: at + 1000,
  });
  return runId;
}

function items(db: Db, job: string) {
  return db
    .query(
      "SELECT id, run_id, acknowledged, failures, resolved_at FROM notification_intents WHERE tag = ? ORDER BY id",
    )
    .all(`failure:${job}`) as Array<{
    id: number;
    run_id: string;
    acknowledged: number;
    failures: number;
    resolved_at: number | null;
  }>;
}

describe("scheduled job failure items (#5699)", () => {
  test("30 daily failures read from cron_runs say so after activity detail was pruned", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      // Twenty-three days of runs whose activity detail is long gone…
      for (let day = 0; day < 23; day++) run(db, store, "scrape", T0 + day * DAY, { span: false });
      // …and the last seven still retained.
      for (let day = 23; day < 30; day++) {
        run(db, store, "scrape", T0 + day * DAY);
        await tick(T0 + day * DAY + 60_000);
      }
      const inbox = notifier.inbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.body).toBe("Failed 30 times in a row over 29 days. Open to see the run.");
      expect(inbox[0]!.failures).toBe(30);
      expect(inbox[0]!.firstFailedAt).toBe(T0);
    } finally {
      db.close();
    }
  });

  test("a running row the job moved past is a failure; the job's latest running row is not", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      run(db, store, "scrape", T0);
      // Died without finishing: its row stays running.
      run(db, store, "scrape", T0 + DAY, { status: "running", span: false });
      run(db, store, "scrape", T0 + 2 * DAY);
      await tick(T0 + 2 * DAY + 60_000);
      expect(notifier.inbox()[0]!.failures).toBe(3);
      // The next run's process died too: its span was closed as interrupted,
      // but its row is the job's latest and still running.
      run(db, store, "scrape", T0 + 3 * DAY, {
        status: "running",
        outcome: "interrupted",
      });
      await tick(T0 + 3 * DAY + 60_000);
      // Not a failure yet: the item still opens the run it counted last.
      expect(notifier.inbox()[0]!.failures).toBe(3);
      expect(notifier.inbox()[0]!.runId).toBe(`cron-scrape-${T0 + 2 * DAY}`);
    } finally {
      db.close();
    }
  });

  test("a job-named failure with no cron_runs history keeps its span streak, and says so", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      for (let i = 0; i < 3; i++) {
        const runId = `ui-sync-${i}`;
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: T0 + i * DAY,
        });
        store.endSpan(`${runId}:root`, {
          outcome: "error",
          reason: "push rejected",
          endedAt: T0 + i * DAY + 1000,
        });
        await tick(T0 + i * DAY + 60_000);
      }
      const inbox = notifier.inbox();
      expect(inbox).toHaveLength(1);
      expect(inbox[0]!.tag).toBe("failure:ui-sync");
      expect(inbox[0]!.failures).toBe(3);
      expect(inbox[0]!.lastError).toBe("push rejected");
      expect(inbox[0]!.body).toBe(
        "Failed 3 times in a row over 2 days. Counted from the last 7 days of activity. Open to see the run.",
      );
    } finally {
      db.close();
    }
  });

  test("repeated failures update one item in place, and its tail is redacted and bounded", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const secret = `Bearer abc${"d".repeat(20)} then sk-ant-${"x".repeat(24)}`;
      const long = `exit code 1; stderr tail: ${"suitor ".repeat(120)}\n${secret}`;
      const ids: number[] = [];
      for (let day = 0; day < 4; day++) {
        run(db, store, "scrape", T0 + day * DAY, { error: long });
        await tick(T0 + day * DAY + 60_000);
        const inbox = notifier.inbox();
        expect(inbox).toHaveLength(1);
        expect(inbox[0]!.failures).toBe(day + 1);
        expect(inbox[0]!.runId).toBe(`cron-scrape-${T0 + day * DAY}`);
        ids.push(inbox[0]!.id);
      }
      expect(new Set(ids).size).toBe(1);
      expect(items(db, "scrape")).toHaveLength(1);
      const tail = notifier.inbox()[0]!.lastError!;
      expect(tail.length).toBeLessThanOrEqual(500);
      expect(tail.endsWith("[redacted] then [redacted]")).toBe(true);
      expect(tail).not.toContain("abc");
      expect(tail).not.toContain("sk-ant");
    } finally {
      db.close();
    }
  });

  test("the next success resolves the open item without the owner", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      run(db, store, "scrape", T0);
      run(db, store, "scrape", T0 + DAY);
      await tick(T0 + DAY + 60_000);
      expect(notifier.inbox()).toHaveLength(1);
      run(db, store, "scrape", T0 + 2 * DAY, { status: "success" });
      await tick(T0 + 2 * DAY + 60_000);
      expect(notifier.inbox()).toHaveLength(0);
      expect(notifier.pending()).toHaveLength(0);
      // The next failure starts a new streak on a new item.
      run(db, store, "scrape", T0 + 3 * DAY);
      await tick(T0 + 3 * DAY + 60_000);
      expect(notifier.inbox().map((i) => i.failures)).toEqual([1]);
      expect(items(db, "scrape").map((i) => i.resolved_at !== null)).toEqual([true, false]);
    } finally {
      db.close();
    }
  });

  test("an upgrade keeps a live pre-item failure as the job's item and settles acknowledged ones", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      // Runs the previous notifier saw, and the intents it wrote for them:
      // one live and delivered, one dismissed.
      const legacy = db.query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', ?, ?, 'Open to see the run.', 'sent', ?, ?, ?)`,
      );
      for (const [job, acknowledged] of [
        ["scrape", 0],
        ["loom", 1],
      ] as const) {
        const runId = run(db, store, job, T0);
        store.rollupRun(runId);
        legacy.run(
          runId,
          `failure:${job}`,
          `${job} failed`,
          acknowledged,
          T0 + 60_000,
          T0 + 60_000,
        );
      }
      // The dismissed job recovered before the upgrade.
      run(db, store, "loom", T0 + 12 * HOUR, { status: "success", span: false });
      // A session's failure is no job's item.
      store.startSpan({
        spanId: "turn-old",
        runId: "turn-old",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        sessionId: "voyage",
        startedAt: T0,
      });
      store.endSpan("turn-old", { outcome: "error", endedAt: T0 + 1000 });
      store.rollupRun("turn-old");
      legacy.run("turn-old", "failure:voyage", "invoke_agent failed", 0, T0 + 60_000, T0 + 60_000);
      // The migration's own upgrade statements, as they ran on those rows.
      const sql = readFileSync(
        new URL("../migrations/128_notification_failure_items.sql", import.meta.url),
        "utf8",
      );
      db.exec(sql.slice(sql.indexOf("-- Rows written before items existed")));
      expect(
        db
          .query(
            "SELECT tag, first_failed_at IS NOT NULL AS item FROM notification_intents ORDER BY id",
          )
          .all(),
      ).toEqual([
        { tag: "failure:scrape", item: 1 },
        { tag: "failure:loom", item: 1 },
        { tag: "failure:voyage", item: 0 },
      ]);

      run(db, store, "scrape", T0 + DAY);
      run(db, store, "loom", T0 + DAY);
      await tick(T0 + DAY + 60_000);
      const scrape = items(db, "scrape");
      expect(scrape.map((i) => [i.run_id, i.failures])).toEqual([[`cron-scrape-${T0 + DAY}`, 2]]);
      // The dismissed one recovered since; its job's next failure is a new item.
      expect(items(db, "loom").map((i) => [i.acknowledged, i.resolved_at !== null])).toEqual([
        [1, true],
        [0, false],
      ]);
      // Only the new item pushed: the live one was already delivered.
      expect(pushes.map((p) => p.title)).toEqual(["loom failed"]);
      expect(notifier.inbox()).toHaveLength(3);
      // The session's intent exposes no item fields.
      expect(notifier.inbox().find((i) => i.tag === "failure:voyage")!.failures).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("a lost cursor neither resurrects an acknowledged item nor rolls it back", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      for (let day = 0; day < 4; day++) {
        run(db, store, "scrape", T0 + day * DAY);
        await tick(T0 + day * DAY + 60_000);
      }
      const delivered = pushes.length;
      const id = notifier.inbox()[0]!.id;
      // Replaying older runs must not walk the count back and cross the
      // third failure a second time.
      db.query("DELETE FROM settings WHERE key = 'activity.notify.cursor'").run();
      await tick(T0 + 4 * DAY);
      expect(pushes).toHaveLength(delivered);
      expect(notifier.inbox().map((i) => [i.id, i.failures])).toEqual([[id, 4]]);

      notifier.acknowledgeAll();
      db.query("DELETE FROM settings WHERE key = 'activity.notify.cursor'").run();
      await tick(T0 + 4 * DAY);
      expect(notifier.inbox()).toHaveLength(0);
      expect(pushes).toHaveLength(delivered);
      expect(items(db, "scrape").map((i) => i.failures)).toEqual([4]);
    } finally {
      db.close();
    }
  });
});

describe("error signature (#5699)", () => {
  test("ignores pids, timestamps, hex ids and temp paths, keeps exit codes", () => {
    const a = errorSignature(
      "exit code 2; stderr tail: [2026-07-12T04:00:01.123Z] pid 48213 run 9f3ab27c1d: cannot open /tmp/brain-scrape.Xa81/state.db\nmore",
    );
    const b = errorSignature(
      "exit code 2; stderr tail: [2026-07-13T04:00:07.004Z]  pid 51007 run 0c41ee9a88: cannot open /tmp/brain-scrape.Qz02/state.db",
    );
    expect(a).toBe(b);
    expect(a).toBe("exit code 2; stderr tail: [<time>] pid <n> run <id>: cannot open <path>");
    expect(errorSignature("exit code 128; stderr tail: fatal")).not.toBe(
      errorSignature("exit code 1; stderr tail: fatal"),
    );
    expect(errorSignature("x /home/penelope/turn-temp-41/a.txt")).toBe("x <path>");
    expect(errorSignature("x /srv/brain/checkpoints/7/a")).toBe("x <path>");
    expect(errorSignature("x /srv/brain/notes/a.md")).toBe("x /srv/brain/notes/a.md");
    expect(errorSignature(null)).toBeNull();
    // Prefixed and letter-only hex ids are ids too (review of #6381).
    expect(errorSignature("x 0xabc123de")).toBe(errorSignature("x 0xd4843def"));
    expect(errorSignature("x deadbeef")).toBe(errorSignature("x feedface"));
  });

  test("a real change pushes once as failing differently; a second change inside a day does not", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      run(db, store, "scrape", T0, {
        error: "exit code 2; stderr tail: pid 1201 at /tmp/a1/x: readonly database",
      });
      await tick(T0 + 60_000);
      run(db, store, "scrape", T0 + 2 * HOUR, {
        error: "exit code 2; stderr tail: pid 3310 at /tmp/b7/x: readonly database",
      });
      await tick(T0 + 2 * HOUR + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["scrape failed"]);
      run(db, store, "scrape", T0 + 3 * HOUR, {
        error: "exit code 128; stderr tail: fatal: not a git repository",
      });
      await tick(T0 + 3 * HOUR + 60_000);
      // The third failure lands on the change: one push, named for the change.
      expect(pushes.map((p) => p.title)).toEqual([
        "scrape failed",
        "scrape is failing differently",
      ]);
      run(db, store, "scrape", T0 + 4 * HOUR, {
        error: "exit code 1; stderr tail: out of disk",
      });
      await tick(T0 + 4 * HOUR + 60_000);
      expect(pushes).toHaveLength(2);
      for (const push of pushes) {
        expect(JSON.stringify(push)).not.toContain("readonly");
        expect(JSON.stringify(push)).not.toContain("git");
      }
    } finally {
      db.close();
    }
  });
});

describe("push cadence (#5699)", () => {
  async function fourteenDays(step: number) {
    const f = setup();
    const pushedAt: number[] = [];
    try {
      for (let at = 0; at <= 14 * DAY; at += step) {
        run(f.db, f.store, "scrape", T0 + at);
        const before = f.pushes.length;
        await f.tick(T0 + at + 60_000);
        if (f.pushes.length > before) pushedAt.push(at / step);
        expect(f.pushes.length - before).toBeLessThanOrEqual(1);
      }
      return pushedAt;
    } finally {
      f.db.close();
    }
  }

  test("a daily job failing for 14 days pushes on days 0, 2 and 9", async () => {
    expect(await fourteenDays(DAY)).toEqual([0, 2, 9]);
  });

  test("an hourly job failing for 14 days pushes at hours 0, 2 and 170", async () => {
    expect(await fourteenDays(HOUR)).toEqual([0, 2, 170]);
  });

  test("after acknowledgement only the weekly reminder or a changed error pushes", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      run(db, store, "scrape", T0);
      await tick(T0 + 60_000);
      notifier.acknowledgeAll();
      // The third failure would have escalated; acknowledged, it does not.
      for (let day = 1; day < 7; day++) {
        run(db, store, "scrape", T0 + day * DAY);
        await tick(T0 + day * DAY + 60_000);
        expect(notifier.inbox()).toHaveLength(0);
      }
      expect(pushes).toHaveLength(1);
      // The count kept updating while acknowledged.
      expect(items(db, "scrape").map((i) => i.failures)).toEqual([7]);
      run(db, store, "scrape", T0 + 7 * DAY);
      await tick(T0 + 7 * DAY + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["scrape failed", "scrape failed"]);
      expect(notifier.inbox()).toHaveLength(1);

      notifier.acknowledgeAll();
      run(db, store, "scrape", T0 + 8 * DAY, {
        error: "exit code 1; stderr tail: the bow will not bend",
      });
      await tick(T0 + 8 * DAY + 60_000);
      expect(pushes.map((p) => p.title).at(-1)).toBe("scrape is failing differently");
      expect(pushes).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  test("a failure the owner watched updates the item but is no push", async () => {
    let watching = true;
    const { db, store, notifier, pushes, tick } = setup({
      watched: () => watching,
    });
    try {
      run(db, store, "scrape", T0);
      await tick(T0 + 60_000);
      expect(pushes).toHaveLength(0);
      expect(notifier.inbox()[0]!.status).toBe("suppressed");
      run(db, store, "scrape", T0 + DAY);
      run(db, store, "scrape", T0 + 2 * DAY);
      await tick(T0 + 2 * DAY + 60_000);
      // The third failure, watched: updated, not pushed.
      expect(pushes).toHaveLength(0);
      expect(notifier.inbox()[0]!.failures).toBe(3);
      watching = false;
      run(db, store, "scrape", T0 + 3 * DAY);
      await tick(T0 + 3 * DAY + 60_000);
      expect(pushes).toHaveLength(0);
      // Never pushed: the reminder counts a week from the first failure.
      run(db, store, "scrape", T0 + 7 * DAY);
      await tick(T0 + 7 * DAY + 60_000);
      expect(pushes).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe("review findings on #6381 (#5699)", () => {
  test("a job with cron history whose only run since success is still running raises nothing", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      run(db, store, "scrape", T0, { status: "success" });
      await tick(T0 + 60_000);
      // The process died: its row stays running and its span was closed interrupted.
      run(db, store, "scrape", T0 + DAY, { status: "running", outcome: "interrupted" });
      await tick(T0 + DAY + 60_000);
      expect(notifier.inbox()).toHaveLength(0);
      expect(pushes).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("the daily limit on failing differently spans the job's items, not one item", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const a = { error: "exit code 1; stderr tail: the bow will not bend" };
      const b = { error: "exit code 2; stderr tail: the loom is unstrung" };
      run(db, store, "scrape", T0, a);
      await tick(T0 + 60_000);
      run(db, store, "scrape", T0 + HOUR, b);
      await tick(T0 + HOUR + 60_000);
      run(db, store, "scrape", T0 + 2 * HOUR, { status: "success" });
      await tick(T0 + 2 * HOUR + 60_000);
      run(db, store, "scrape", T0 + 3 * HOUR, a);
      await tick(T0 + 3 * HOUR + 60_000);
      run(db, store, "scrape", T0 + 4 * HOUR, b);
      await tick(T0 + 4 * HOUR + 60_000);
      expect(pushes.map((p) => p.title)).toEqual([
        "scrape failed",
        "scrape is failing differently",
        "scrape failed",
      ]);
    } finally {
      db.close();
    }
  });

  test("an upgrade replay does not raise a dismissed outage's coalesced run again", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      // The previous notifier: one intent for the first run, the second
      // coalesced onto it inside the old quiet window, then dismissed.
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      const second = run(db, store, "scrape", T0 + HOUR);
      store.rollupRun(second);
      db.query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', 'failure:scrape', 'scrape failed', 'Open to see the run.', 'sent', 1, ?, ?)`,
      ).run(first, T0 + 60_000, T0 + 2 * HOUR);
      const sql = readFileSync(
        new URL("../migrations/128_notification_failure_items.sql", import.meta.url),
        "utf8",
      );
      db.exec(sql.slice(sql.indexOf("-- Rows written before items existed")));
      // First upgrade: no cursor yet, so every retained change replays.
      await tick(T0 + 3 * HOUR);
      expect(notifier.inbox()).toHaveLength(0);
      expect(pushes).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("a span-only job keeps its item when its earlier failure's detail was pruned", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const fail = async (runId: string, at: number) => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, {
          outcome: "error",
          reason: "push rejected",
          endedAt: at + 1000,
        });
        await tick(at + 60_000);
      };
      await fail("ui-sync-1", T0);
      const id = notifier.inbox()[0]!.id;
      db.query("DELETE FROM activity_spans WHERE run_id = 'ui-sync-1'").run();
      await fail("ui-sync-2", T0 + 9 * DAY);
      expect(notifier.inbox().map((i) => i.id)).toEqual([id]);
    } finally {
      db.close();
    }
  });

  test("an orphaned run closed after a later success raises nothing", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      // The earlier run hangs; its row stays running and its span stays open.
      db.query(
        "INSERT INTO cron_runs (job_name, started_at, status) VALUES ('scrape', ?, 'running')",
      ).run(T0);
      store.startSpan({
        spanId: "orphan:root",
        runId: "orphan",
        name: "cron scrape",
        kind: "cron",
        origin: "cron",
        jobName: "scrape",
        startedAt: T0,
      });
      run(db, store, "scrape", T0 + DAY, { status: "success" });
      await tick(T0 + DAY + 60_000);
      store.endSpan("orphan:root", { outcome: "interrupted", endedAt: T0 + DAY + HOUR });
      await tick(T0 + DAY + 2 * HOUR);
      // The watchdog flagged the hung run as stuck; that notice is not the failure.
      expect(notifier.inbox().filter((i) => i.kind === "failure")).toHaveLength(0);
      expect(pushes.map((p) => p.title)).toEqual(["scrape is taking unusually long"]);
    } finally {
      db.close();
    }
  });

  test("a quiet failure does not postpone a failed delivery's retry", async () => {
    const { db, store, notifier } = setup();
    try {
      // The retry backoff reads the wall clock, so this test runs on it.
      const start = Date.now() - 2 * HOUR;
      run(db, store, "scrape", start);
      await notifier.tick(start + 60_000);
      const id = notifier.inbox()[0]!.id;
      await notifier.markDelivered(id, "send_failed");
      db.query("UPDATE notification_intents SET updated_at = ? WHERE id = ?").run(
        Date.now() - 10 * 60_000,
        id,
      );
      expect(notifier.pending().map((i) => i.id)).toEqual([id]);
      run(db, store, "scrape", Date.now() - 60_000);
      await notifier.tick(Date.now());
      expect(notifier.pending().map((i) => i.id)).toEqual([id]);
    } finally {
      db.close();
    }
  });

  test("a delivery that settles after a newer push point leaves the newer push queued", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0, { error: "exit code 1; stderr tail: the bow will not bend" });
      await notifier.tick(T0 + 60_000);
      const inFlight = notifier.pending()[0]!;
      run(db, store, "scrape", T0 + HOUR, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      await notifier.tick(T0 + HOUR + 60_000);
      await notifier.markDelivered(inFlight.id, "sent", inFlight.pushCount);
      expect(notifier.pending().map((i) => [i.id, i.title])).toEqual([
        [inFlight.id, "scrape is failing differently"],
      ]);
    } finally {
      db.close();
    }
  });

  test("a scheduled job's success leaves a compute failure of the same name alone", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      store.startSpan({
        spanId: "compute-1",
        runId: "compute-1",
        name: "compute",
        kind: "tool",
        origin: "compute",
        sessionId: "voyage",
        jobName: "validate",
        startedAt: T0,
      });
      store.endSpan("compute-1", { outcome: "error", endedAt: T0 + 1000 });
      await tick(T0 + 60_000);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["compute-1"]);
      run(db, store, "validate", T0 + HOUR, { status: "success" });
      await tick(T0 + HOUR + 60_000);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["compute-1"]);
    } finally {
      db.close();
    }
  });

  test("an item raised again is listed ahead of newer notices", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0, { error: "exit code 1; stderr tail: the bow will not bend" });
      await notifier.tick(T0 + 60_000);
      for (let i = 0; i < 50; i++) {
        run(db, store, `job-${i}`, T0 + HOUR + i * 1000);
        await notifier.tick(T0 + HOUR + i * 1000 + 500);
      }
      run(db, store, "scrape", T0 + 2 * HOUR, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      await notifier.tick(T0 + 2 * HOUR + 60_000);
      expect(notifier.inbox(50)[0]!.tag).toBe("failure:scrape");
    } finally {
      db.close();
    }
  });

  test("a span-only job's single failure says its count covers retained activity only", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      store.startSpan({
        spanId: "ui-sync-1:root",
        runId: "ui-sync-1",
        name: "cron ui-sync",
        kind: "cron",
        origin: "cron",
        jobName: "ui-sync",
        startedAt: T0,
      });
      store.endSpan("ui-sync-1:root", {
        outcome: "error",
        reason: "push rejected",
        endedAt: T0 + 1000,
      });
      await tick(T0 + 60_000);
      expect(notifier.inbox()[0]!.body).toBe(
        "Failed once. Counted from the last 7 days of activity. Open to see the run.",
      );
    } finally {
      db.close();
    }
  });

  test("a compute failure named like a job neither coalesces onto nor dismisses the job's item", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      run(db, store, "validate", T0);
      await tick(T0 + 60_000);
      const job = notifier.inbox()[0]!.id;
      const compute = async (runId: string, at: number) => {
        store.startSpan({
          spanId: runId,
          runId,
          name: "compute",
          kind: "tool",
          origin: "compute",
          sessionId: "voyage",
          jobName: "validate",
          startedAt: at,
        });
        store.endSpan(runId, { outcome: "error", endedAt: at + 1000 });
        await tick(at + 60_000);
      };
      // Inside the job item's quiet window, and after it.
      await compute("compute-1", T0 + HOUR);
      expect(notifier.inbox().map((i) => i.runId)).toContain("compute-1");
      await compute("compute-2", T0 + DAY);
      const inbox = notifier.inbox();
      expect(inbox.map((i) => i.id)).toContain(job);
      expect(inbox.map((i) => i.runId)).toContain("compute-2");
    } finally {
      db.close();
    }
  });

  test("the weekly reminder counts from the job's last push, across its items", async () => {
    let watching = false;
    const { db, store, pushes, tick } = setup({ watched: () => watching });
    try {
      run(db, store, "scrape", T0);
      await tick(T0 + 60_000);
      run(db, store, "scrape", T0 + DAY, { status: "success" });
      await tick(T0 + DAY + 60_000);
      // The next outage starts while the owner watches: its item never pushed.
      watching = true;
      run(db, store, "scrape", T0 + 3 * DAY);
      await tick(T0 + 3 * DAY + 60_000);
      watching = false;
      expect(pushes).toHaveLength(1);
      // A week after the job's last push, though five days into this item.
      run(db, store, "scrape", T0 + 8 * DAY);
      await tick(T0 + 8 * DAY + 60_000);
      expect(pushes).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});

describe("review round 2 on #6381 (#5699)", () => {
  const compute = (
    store: ActivityStore,
    runId: string,
    job: string,
    at: number,
    outcome: "error" | "success",
  ) => {
    store.startSpan({
      spanId: runId,
      runId,
      name: "compute",
      kind: "tool",
      origin: "compute",
      sessionId: "voyage",
      jobName: job,
      startedAt: at,
    });
    store.endSpan(runId, { outcome, endedAt: at + 1000 });
  };
  const upgrade = (db: Db) => {
    const sql = readFileSync(
      new URL("../migrations/128_notification_failure_items.sql", import.meta.url),
      "utf8",
    );
    db.exec(sql.slice(sql.indexOf("-- Rows written before items existed")));
  };
  const legacyRow = (db: Db, runId: string, job: string, acknowledged: number, at: number) =>
    db
      .query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', ?, ?, 'Open to see the run.', 'sent', ?, ?, ?) RETURNING id`,
      )
      .get(runId, `failure:${job}`, `${job} failed`, acknowledged, at, at) as { id: number };

  test("a compute success named like the job is no recovery of it", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      run(db, store, "scrape", T0);
      compute(store, "compute-ok", "scrape", T0 + HOUR, "success");
      await tick(T0 + HOUR + 60_000);
      expect(notifier.inbox().map((i) => i.tag)).toEqual(["failure:scrape"]);
    } finally {
      db.close();
    }
  });

  test("a span streak counts only the job's own scheduled runs", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const sync = async (runId: string, at: number) => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, {
          outcome: "error",
          reason: "push rejected",
          endedAt: at + 1000,
        });
        await tick(at + 60_000);
      };
      await sync("ui-sync-1", T0);
      compute(store, "compute-bad", "ui-sync", T0 + DAY, "error");
      await tick(T0 + DAY + 60_000);
      await sync("ui-sync-2", T0 + 2 * DAY);
      expect(
        notifier.inbox().find((i) => i.tag === "failure:ui-sync" && i.failures)!.failures,
      ).toBe(2);
    } finally {
      db.close();
    }
  });

  test("a run still in progress in cron_runs neither updates nor raises an acknowledged item", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      await tick(T0 + 60_000);
      notifier.acknowledgeAll();
      run(db, store, "scrape", T0 + 7 * DAY, { status: "running", outcome: "interrupted" });
      await tick(T0 + 7 * DAY + 60_000);
      expect(pushes).toHaveLength(1);
      expect(notifier.inbox()).toHaveLength(0);
      expect(items(db, "scrape").map((i) => i.run_id)).toEqual([first]);
    } finally {
      db.close();
    }
  });

  test("the cadence follows cron_runs starts, not the spans opened a moment later", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const pushedOn: number[] = [];
      for (let day = 0; day <= 14; day++) {
        const before = pushes.length;
        run(db, store, "scrape", T0 + day * DAY, {
          spanDelay: day === 2 ? 10 : day === 9 ? 1 : 0,
        });
        await tick(T0 + day * DAY + 60_000);
        if (pushes.length > before) pushedOn.push(day);
      }
      expect(pushedOn).toEqual([0, 2, 9]);
    } finally {
      db.close();
    }
  });

  test("an upgraded live item tells the next failure's changed error and keeps its push anchor", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const old = run(db, store, "scrape", T0, {
        error: "exit code 1; stderr tail: the bow will not bend",
      });
      store.rollupRun(old);
      legacyRow(db, old, "scrape", 0, T0 + 60_000);
      upgrade(db);
      run(db, store, "scrape", T0 + HOUR, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      await tick(T0 + HOUR + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["scrape is failing differently"]);
      // Its last push was the old notice: the weekly reminder counts from there.
      expect(
        db
          .query("SELECT last_pushed_at FROM notification_intents WHERE run_id = ?")
          .get(`cron-scrape-${T0 + HOUR}`),
      ).toEqual({ last_pushed_at: T0 + HOUR });
    } finally {
      db.close();
    }
  });

  test("an upgraded item of a long outage reminds a week after its last notice, not its first failure", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      // A month of daily failures; the previous notifier's latest notice is from the last one.
      for (let day = 0; day < 29; day++) run(db, store, "scrape", T0 + day * DAY, { span: false });
      const old = run(db, store, "scrape", T0 + 29 * DAY);
      store.rollupRun(old);
      legacyRow(db, old, "scrape", 0, T0 + 29 * DAY + 60_000);
      upgrade(db);
      for (let day = 30; day <= 32; day++) {
        run(db, store, "scrape", T0 + day * DAY);
        await tick(T0 + day * DAY + 60_000);
      }
      expect(pushes).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("an upgraded acknowledged item of a continuing outage stays quiet", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      const old = run(db, store, "scrape", T0);
      store.rollupRun(old);
      const { id } = legacyRow(db, old, "scrape", 1, T0 + 60_000);
      upgrade(db);
      run(db, store, "scrape", T0 + HOUR);
      await tick(T0 + HOUR + 60_000);
      expect(pushes).toHaveLength(0);
      expect(notifier.inbox()).toHaveLength(0);
      expect(items(db, "scrape").map((i) => [i.id, i.failures])).toEqual([[id, 2]]);
    } finally {
      db.close();
    }
  });

  test("a watched failure leaves a queued push as it was", async () => {
    let watching = false;
    const { db, store, notifier } = setup({ watched: () => watching });
    try {
      const first = run(db, store, "scrape", T0);
      await notifier.tick(T0 + 60_000);
      watching = true;
      run(db, store, "scrape", T0 + HOUR);
      await notifier.tick(T0 + HOUR + 60_000);
      expect(notifier.pending().map((i) => [i.runId, i.body])).toEqual([
        [first, "Open to see the run."],
      ]);
      // The item itself still counts the watched failure.
      expect(items(db, "scrape").map((i) => i.failures)).toEqual([2]);
    } finally {
      db.close();
    }
  });

  test("a success recorded only in cron_runs still resolves the item", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0);
      await notifier.tick(T0 + 60_000);
      // The run succeeded, but its span never closed.
      run(db, store, "scrape", T0 + DAY, { status: "success", span: false });
      await notifier.tick(T0 + DAY + 60_000);
      expect(notifier.inbox()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("retention keeps an acknowledged item while its outage is open", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0);
      await notifier.tick(T0 + 60_000);
      notifier.acknowledgeAll();
      db.query("UPDATE notification_intents SET updated_at = ?").run(Date.now() - 31 * DAY);
      expect(await notifier.pruneAcknowledged(30 * DAY)).toBe(0);
      expect(items(db, "scrape")).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

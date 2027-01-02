/**
 * A scheduled job's failure item (#5699): one durable item per failing job,
 * its streak read from `cron_runs` rather than pruned activity, the redacted
 * error tail for the authenticated inbox, and the escalating push cadence —
 * first failure, a changed error signature (at most daily), the third
 * failure, then weekly. Pushes are counted through the push-sender double,
 * never by rows.
 */
import { describe, expect, test } from "bun:test";

import {
  LEGACY_CRON_RUN,
  LEGACY_RUN_START,
  createActivityNotifier,
  errorSignature,
} from "../src/activity/notify";
import { redactCredentials } from "../src/activity/runtime-status";
import { createPushSender } from "../src/activity/push-sender";
import { createActivityStore, type ActivityStore } from "../src/activity/store";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { setSetting } from "../src/db/settings";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** A fixed origin far enough back that every simulated run is in the past. */
const T0 = Date.UTC(2026, 5, 1);

type Db = ReturnType<typeof createUiDb>;

function setup(options?: { watched?: (scope: { runId?: string; sessionId?: string }) => boolean }) {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "test" });
  const notifier = createActivityNotifier({
    db,
    store,
    isWatched: (scope) => options?.watched?.(scope) ?? false,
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
        "Failed 3 times in a row over 2 days. Activity keeps 7 days of detail, so older failures may be missing. Open to see the run.",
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
    expect(a).toBe("exit code 2; stderr tail: [<time>] pid <id> run <id>: cannot open <path>");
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
    expect(errorSignature("at 1783828800.120 boom")).toBe(errorSignature("at 1783829000.900 boom"));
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
        "Failed once. Activity keeps 7 days of detail, so older failures may be missing. Open to see the run.",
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

  test("a watched failure moves the inbox to its run, and leaves a queued push as it was", async () => {
    let watching = false;
    const { db, store, notifier } = setup({ watched: () => watching });
    try {
      const first = run(db, store, "scrape", T0);
      await notifier.tick(T0 + 60_000);
      watching = true;
      const second = run(db, store, "scrape", T0 + HOUR);
      await notifier.tick(T0 + HOUR + 60_000);
      expect(notifier.pending().map((i) => [i.runId, i.body])).toEqual([
        [first, "Open to see the run."],
      ]);
      expect(notifier.inbox().map((i) => [i.runId, i.failures])).toEqual([[second, 2]]);
      expect(notifier.inbox()[0]!.body).toBe(
        "Failed 2 times in a row over 1 hour. Open to see the run.",
      );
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

describe("notices from before items (#5699)", () => {
  /** A failure notice the notifier wrote before items existed, for a scheduled run. */
  const notice = (db: Db, runId: string, job: string, acknowledged: number, at: number) =>
    db
      .query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', ?, ?, 'Open to see the run.', 'sent', ?, ?, ?) RETURNING id`,
      )
      .get(runId, `failure:${job}`, `${job} failed`, acknowledged, at, at) as { id: number };
  const acknowledgedOf = (db: Db, id: number) =>
    (
      db.query("SELECT acknowledged FROM notification_intents WHERE id = ?").get(id) as {
        acknowledged: number;
      }
    ).acknowledged;

  test("a job's first item supersedes a live notice and counts the whole outage from cron_runs", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      // Four hourly failures; the old notifier noticed the first and coalesced the rest.
      const first = run(db, store, "scrape", T0);
      for (let hour = 1; hour < 4; hour++) run(db, store, "scrape", T0 + hour * HOUR);
      const { id } = notice(db, first, "scrape", 0, T0 + 60_000);
      // A saved cursor: the old notifier already saw those runs.
      setSetting(db, "activity.notify.cursor", store.latestChangeCursor());
      run(db, store, "scrape", T0 + 4 * HOUR);
      await tick(T0 + 4 * HOUR + 60_000);
      const inbox = notifier.inbox();
      expect(inbox.map((i) => [i.failures, i.firstFailedAt])).toEqual([[5, T0]]);
      expect(inbox[0]!.lastError).toBe("exit code 2; stderr tail: the loom is unstrung");
      expect(acknowledgedOf(db, id)).toBe(1);
      expect(pushes.map((p) => p.title)).toEqual(["scrape failed"]);
      // The fifth failure is no third: the next unchanged one does not escalate.
      run(db, store, "scrape", T0 + 5 * HOUR);
      await tick(T0 + 5 * HOUR + 60_000);
      expect(pushes).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("an outage the owner dismissed stays quiet, and reminds a week after its notice", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      notice(db, first, "scrape", 1, T0 + 60_000);
      await notifier.tick(T0 + 60_000);
      const pushedOn: number[] = [];
      for (let day = 1; day <= 8; day++) {
        const before = pushes.length;
        run(db, store, "scrape", T0 + day * DAY);
        await tick(T0 + day * DAY + 60_000);
        if (pushes.length > before) pushedOn.push(day);
      }
      expect(pushedOn).toEqual([8]);
    } finally {
      db.close();
    }
  });

  test("a dismissed outage whose error changed, or whose job recovered, pushes", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const a = run(db, store, "scrape", T0, {
        error: "exit code 1; stderr tail: the bow will not bend",
      });
      store.rollupRun(a);
      notice(db, a, "scrape", 1, T0 + 60_000);
      const b = run(db, store, "loom", T0);
      store.rollupRun(b);
      notice(db, b, "loom", 1, T0 + 60_000);
      run(db, store, "loom", T0 + 12 * HOUR, { status: "success", span: false });
      await tick(T0 + 12 * HOUR);
      // A run started before the owner dismissed it, finishing after with another error.
      run(db, store, "scrape", T0 + DAY, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      run(db, store, "loom", T0 + DAY);
      await tick(T0 + DAY + 60_000);
      expect(pushes.map((p) => p.title).sort()).toEqual([
        "loom failed",
        "scrape is failing differently",
      ]);
    } finally {
      db.close();
    }
  });

  test("a span-only job's live notice gives way to a new outage's item after it recovered", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      const sync = (runId: string, at: number, outcome: "error" | "success") => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, { outcome, endedAt: at + 1000 });
      };
      sync("ui-sync-1", T0, "error");
      const { id } = notice(db, "ui-sync-1", "ui-sync", 0, T0 + 60_000);
      sync("ui-sync-2", T0 + HOUR, "success");
      await notifier.tick(T0 + HOUR + 60_000);
      sync("ui-sync-3", T0 + DAY, "error");
      await tick(T0 + DAY + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["ui-sync failed"]);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["ui-sync-3"]);
      expect(acknowledgedOf(db, id)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("a compute notice with the job's name neither settles nor stands for the job's dismissal", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      notice(db, first, "scrape", 1, T0 + 60_000);
      // A newer notice of a compute job with the same name, still live.
      store.startSpan({
        spanId: "compute-1",
        runId: "compute-1",
        name: "compute",
        kind: "tool",
        origin: "compute",
        sessionId: "voyage",
        jobName: "scrape",
        startedAt: T0 + HOUR,
      });
      store.endSpan("compute-1", { outcome: "error", endedAt: T0 + HOUR + 1000 });
      const compute = notice(db, "compute-1", "scrape", 0, T0 + HOUR + 60_000);
      await tick(T0 + HOUR + 60_000);
      run(db, store, "scrape", T0 + DAY);
      await tick(T0 + DAY + 60_000);
      expect(pushes).toHaveLength(0);
      expect(acknowledgedOf(db, compute.id)).toBe(0);
    } finally {
      db.close();
    }
  });

  test("a notice whose run has no rollup is still known by its retained root span", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      const { id } = notice(db, first, "scrape", 0, T0 + 60_000);
      await notifier.tick(T0 + 60_000);
      run(db, store, "scrape", T0 + DAY);
      await tick(T0 + DAY + 60_000);
      expect(acknowledgedOf(db, id)).toBe(1);
      expect(notifier.inbox()).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe("review round 3 on #6381 (#5699)", () => {
  test("a span-only count never falls within its item, so it escalates once", async () => {
    const { db, store, notifier, pushes, tick } = setup();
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
      await sync("s-0", T0);
      await sync("s-24", T0 + 24 * HOUR);
      await sync("s-48", T0 + 48 * HOUR);
      expect(pushes).toHaveLength(2);
      db.query("DELETE FROM activity_spans WHERE run_id IN ('s-0', 's-24')").run();
      await sync("s-193", T0 + 193 * HOUR);
      await sync("s-194", T0 + 194 * HOUR);
      expect(notifier.inbox()[0]!.failures).toBe(5);
      // Neither is a push: the outage escalated at hour 48, and its weekly
      // reminder is due at hour 216.
      expect(pushes).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});

describe("review round 4 on #6381 (#5699)", () => {
  const notice = (
    db: Db,
    runId: string,
    job: string,
    acknowledged: number,
    at: number,
    touchedAt = at,
  ) =>
    db
      .query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', ?, ?, 'Open to see the run.', 'sent', ?, ?, ?) RETURNING id`,
      )
      .get(runId, `failure:${job}`, `${job} failed`, acknowledged, at, touchedAt) as { id: number };
  const acknowledgedOf = (db: Db, id: number) =>
    (
      db.query("SELECT acknowledged FROM notification_intents WHERE id = ?").get(id) as {
        acknowledged: number;
      }
    ).acknowledged;

  test("runs whose processes died one after another still raise the outage", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      for (let day = 0; day < 4; day++) {
        // Each died; its span was swept as interrupted before the next run began.
        run(db, store, "scrape", T0 + day * DAY, { status: "running", outcome: "interrupted" });
        await tick(T0 + day * DAY + HOUR);
      }
      expect(notifier.inbox().map((i) => i.failures)).toEqual([3]);
      expect(pushes.map((p) => p.title)).toEqual([
        "scrape was interrupted",
        "scrape was interrupted",
      ]);
    } finally {
      db.close();
    }
  });

  test("a replayed run from before the owner dismissed the notice stays dismissed", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0, {
        error: "exit code 1; stderr tail: the bow will not bend",
      });
      store.rollupRun(first);
      // Coalesced by the old notifier before the dismissal: one with another
      // error, and one more than a week after the notice.
      run(db, store, "scrape", T0 + HOUR, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      run(db, store, "scrape", T0 + 8 * DAY, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      notice(db, first, "scrape", 1, T0 + 60_000, T0 + 9 * DAY);
      await tick(T0 + 9 * DAY + HOUR);
      expect(notifier.inbox()).toHaveLength(0);
      expect(pushes).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("a success settles the job's notices from before items too", async () => {
    const { db, store, notifier } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      const { id } = notice(db, first, "scrape", 0, T0 + 60_000);
      await notifier.tick(T0 + 60_000);
      run(db, store, "scrape", T0 + DAY, { status: "success" });
      await notifier.tick(T0 + DAY + 60_000);
      expect(acknowledgedOf(db, id)).toBe(1);
      expect(notifier.inbox()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("a success recorded only in cron_runs settles the job's notices from before items", async () => {
    const { db, store, notifier } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      const { id } = notice(db, first, "scrape", 0, T0 + 60_000);
      await notifier.tick(T0 + 60_000);
      run(db, store, "scrape", T0 + DAY, { status: "success", span: false });
      await notifier.tick(T0 + DAY + 60_000);
      expect(acknowledgedOf(db, id)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("a dismissed notice over a week old is due its weekly reminder", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      notice(db, first, "scrape", 1, T0 + 60_000);
      await tick(T0 + 60_000);
      run(db, store, "scrape", T0 + 8 * DAY);
      await tick(T0 + 8 * DAY + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["scrape failed"]);
    } finally {
      db.close();
    }
  });

  test("a changed error reopening a dismissed notice says so, once a day", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0, {
        error: "exit code 1; stderr tail: the bow will not bend",
      });
      store.rollupRun(first);
      // Already past its third failure when it was dismissed; the old
      // notifier coalesced the later two.
      for (const hour of [1, 2])
        run(db, store, "scrape", T0 + hour * HOUR, {
          error: "exit code 1; stderr tail: the bow will not bend",
          span: false,
        });
      notice(db, first, "scrape", 1, T0 + 60_000);
      await tick(T0 + 60_000);
      run(db, store, "scrape", T0 + DAY, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      await tick(T0 + DAY + 60_000);
      run(db, store, "scrape", T0 + DAY + HOUR, {
        error: "exit code 3; stderr tail: the suitors feast",
      });
      await tick(T0 + DAY + HOUR + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["scrape is failing differently"]);
    } finally {
      db.close();
    }
  });

  test("a success known only from its rollup still ends a span-only outage", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const sync = (runId: string, at: number, outcome: "error" | "success") => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, { outcome, endedAt: at + 1000 });
        store.rollupRun(runId);
      };
      sync("s-1", T0, "error");
      await tick(T0 + 60_000);
      const first = notifier.inbox()[0]!.id;
      // The success's detail is pruned before the notifier sees it.
      sync("s-2", T0 + DAY, "success");
      db.query("DELETE FROM activity_spans WHERE run_id = 's-2'").run();
      db.query("DELETE FROM activity_changes WHERE run_id = 's-2'").run();
      sync("s-3", T0 + 2 * DAY, "error");
      await tick(T0 + 2 * DAY + 60_000);
      const inbox = notifier.inbox();
      expect(inbox.map((i) => i.failures)).toEqual([1]);
      expect(inbox[0]!.id).not.toBe(first);
    } finally {
      db.close();
    }
  });

  test("a redacted id inside a temp path is part of the path", () => {
    const uuid = "0b7f6a3e-1c2d-4e5f-8a9b-c0d1e2f3a4b5";
    expect(errorSignature(redactCredentials(`cannot open /tmp/${uuid}/one`))).toBe(
      errorSignature(redactCredentials(`cannot open /tmp/${uuid}/two`)),
    );
  });

  test("dismissing a card read before a newer push leaves the newer push standing", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0, { error: "exit code 1; stderr tail: the bow will not bend" });
      await notifier.tick(T0 + 60_000);
      const read = notifier.inbox()[0]!;
      run(db, store, "scrape", T0 + HOUR, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      await notifier.tick(T0 + HOUR + 60_000);
      expect(await notifier.acknowledge(read.id, read.version)).toBe(false);
      expect(notifier.pending().map((i) => i.title)).toEqual(["scrape is failing differently"]);
      const current = notifier.inbox()[0]!;
      expect(await notifier.acknowledge(current.id, current.version)).toBe(true);
      expect(notifier.inbox()).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe("review round 5 on #6381 (#5699)", () => {
  const notice = (
    db: Db,
    runId: string,
    job: string,
    acknowledged: number,
    at: number,
    touchedAt = at,
  ) =>
    db
      .query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', ?, ?, 'Open to see the run.', 'sent', ?, ?, ?) RETURNING id`,
      )
      .get(runId, `failure:${job}`, `${job} failed`, acknowledged, at, touchedAt) as { id: number };
  const bow = { error: "exit code 1; stderr tail: the bow will not bend" };
  const loom = { error: "exit code 2; stderr tail: the loom is unstrung" };

  test("no run from before the job's last push or dismissal raises a push", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0, bow);
      store.rollupRun(first);
      run(db, store, "scrape", T0 + HOUR, bow);
      run(db, store, "scrape", T0 + 2 * HOUR, loom);
      notice(db, first, "scrape", 1, T0 + 60_000, T0 + 3 * HOUR);
      // No cursor yet: every retained change replays.
      await tick(T0 + 4 * HOUR);
      expect(notifier.inbox()).toHaveLength(0);
      expect(pushes).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("a span-only job's success known only from its rollup resolves its item at the next tick", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const sync = (runId: string, at: number, outcome: "error" | "success") => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, { outcome, endedAt: at + 1000 });
        store.rollupRun(runId);
      };
      sync("s-1", T0, "error");
      await tick(T0 + 60_000);
      sync("s-2", T0 + DAY, "success");
      db.query("DELETE FROM activity_spans WHERE run_id = 's-2'").run();
      db.query("DELETE FROM activity_changes WHERE run_id = 's-2'").run();
      await tick(T0 + DAY + 60_000);
      expect(notifier.inbox()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("an item raised by a run still in progress opens the failure it counted", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0, { status: "running", outcome: "interrupted" });
      await notifier.tick(T0 + HOUR);
      run(db, store, "scrape", T0 + DAY, { status: "running", outcome: "interrupted" });
      await notifier.tick(T0 + DAY + HOUR);
      const counted = `cron-scrape-${T0}`;
      expect(notifier.inbox().map((i) => [i.runId, i.spanId, i.failures])).toEqual([
        [counted, `${counted}:root`, 1],
      ]);
      expect(notifier.pending().map((i) => i.runId)).toEqual([counted]);
    } finally {
      db.close();
    }
  });

  test("a notice the old notifier wrote after the job recovered does not dismiss the next outage", async () => {
    const { db, store, pushes, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      run(db, store, "scrape", T0 + DAY, { status: "success" });
      // Written late, from an offline backlog, after that success; then dismissed.
      notice(db, first, "scrape", 1, T0 + 2 * DAY);
      await tick(T0 + 2 * DAY);
      pushes.length = 0;
      run(db, store, "scrape", T0 + 3 * DAY);
      await tick(T0 + 3 * DAY + 60_000);
      expect(pushes.map((p) => p.title)).toEqual(["scrape failed"]);
    } finally {
      db.close();
    }
  });

  test("the inbox title follows the latest run; a queued push keeps its own", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0, { outcome: "interrupted" });
      await notifier.tick(T0 + 60_000);
      run(db, store, "scrape", T0 + HOUR);
      await notifier.tick(T0 + HOUR + 60_000);
      expect(notifier.inbox().map((i) => i.title)).toEqual(["scrape failed"]);
      expect(notifier.pending().map((i) => i.title)).toEqual(["scrape was interrupted"]);
    } finally {
      db.close();
    }
  });

  test("a quoted temp path with a space is one path", () => {
    expect(errorSignature("cannot open '/tmp/loom thread-abc/file'")).toBe(
      errorSignature("cannot open '/tmp/loom thread-xyz/file'"),
    );
  });

  test("a job that recovered while another's push was in flight is not pushed", async () => {
    const db = createUiDb(":memory:");
    const store = createActivityStore(db, { writer: "test" });
    const notifier = createActivityNotifier({ db, store, isWatched: () => false });
    const sent: string[] = [];
    let recovered = false;
    const sender = createPushSender(db, {
      send: async (_sub, payload) => {
        sent.push(JSON.parse(payload).title);
        if (!recovered) {
          recovered = true;
          run(db, store, "loom", T0 + HOUR, { status: "success" });
          await notifier.tick(T0 + HOUR + 60_000);
        }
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
    try {
      run(db, store, "scrape", T0);
      run(db, store, "loom", T0 + 1000);
      await notifier.tick(T0 + 60_000);
      await sender.deliverPending(notifier);
      expect(sent).toEqual(["scrape failed"]);
    } finally {
      await sender.close();
      db.close();
    }
  });
});

describe("review round 6 on #6381 (#5699)", () => {
  const notice = (db: Db, runId: string, job: string, acknowledged: number, at: number) =>
    db
      .query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'failure', ?, ?, 'Open to see the run.', 'sent', ?, ?, ?) RETURNING id`,
      )
      .get(runId, `failure:${job}`, `${job} failed`, acknowledged, at, at) as { id: number };
  const acknowledgedOf = (db: Db, id: number) =>
    (
      db.query("SELECT acknowledged FROM notification_intents WHERE id = ?").get(id) as {
        acknowledged: number;
      }
    ).acknowledged;
  /** A run whose span and changes were pruned before the notifier saw them; its rollup remains. */
  const pruned = (db: Db, store: ActivityStore, runId: string) => {
    store.rollupRun(runId);
    db.query("DELETE FROM activity_spans WHERE run_id = ?").run(runId);
    db.query("DELETE FROM activity_changes WHERE run_id = ?").run(runId);
  };

  test("a new outage after an unseen recovery is raised even when its run is still in progress", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      for (let day = 0; day < 3; day++) run(db, store, "scrape", T0 + day * DAY);
      await tick(T0 + 2 * DAY + 60_000);
      const old = notifier.inbox()[0]!.id;
      pruned(db, store, run(db, store, "scrape", T0 + 3 * DAY, { status: "success" }));
      pruned(
        db,
        store,
        run(db, store, "scrape", T0 + 4 * DAY, { status: "running", outcome: "interrupted" }),
      );
      run(db, store, "scrape", T0 + 5 * DAY, { status: "running", outcome: "interrupted" });
      const before = pushes.length;
      await tick(T0 + 5 * DAY + HOUR);
      const inbox = notifier.inbox();
      expect(inbox.map((i) => i.failures)).toEqual([1]);
      expect(inbox[0]!.id).not.toBe(old);
      expect(pushes.length).toBe(before + 1);
    } finally {
      db.close();
    }
  });

  test("the counted failure is linked by its rollup when its span was pruned", async () => {
    const { db, store, notifier } = setup();
    try {
      const counted = run(db, store, "scrape", T0, { status: "running", outcome: "interrupted" });
      pruned(db, store, counted);
      run(db, store, "scrape", T0 + DAY, { status: "running", outcome: "interrupted" });
      await notifier.tick(T0 + DAY + HOUR);
      expect(notifier.inbox().map((i) => i.runId)).toEqual([counted]);
    } finally {
      db.close();
    }
  });

  test("whether the owner watched is asked of the run the item opens", async () => {
    for (const [watchedRun, pushed] of [
      [`cron-scrape-${T0}`, 0],
      [`cron-scrape-${T0 + DAY}`, 1],
    ] as const) {
      const { db, store, pushes, tick } = setup({ watched: (scope) => scope.runId === watchedRun });
      try {
        run(db, store, "scrape", T0, { status: "running", outcome: "interrupted" });
        await tick(T0 + HOUR);
        run(db, store, "scrape", T0 + DAY, { status: "running", outcome: "interrupted" });
        await tick(T0 + DAY + HOUR);
        expect(pushes).toHaveLength(pushed);
      } finally {
        db.close();
      }
    }
  });

  test("a success known only from its rollup settles a span-only job's old notice", async () => {
    const { db, store, notifier } = setup();
    try {
      const sync = (runId: string, at: number, outcome: "error" | "success") => {
        store.startSpan({
          spanId: `${runId}:root`,
          runId,
          name: "cron ui-sync",
          kind: "cron",
          origin: "cron",
          jobName: "ui-sync",
          startedAt: at,
        });
        store.endSpan(`${runId}:root`, { outcome, endedAt: at + 1000 });
        store.rollupRun(runId);
      };
      sync("s-1", T0, "error");
      const { id } = notice(db, "s-1", "ui-sync", 0, T0 + 60_000);
      await notifier.tick(T0 + 60_000);
      sync("s-2", T0 + DAY, "success");
      pruned(db, store, "s-2");
      await notifier.tick(T0 + DAY + 60_000);
      expect(acknowledgedOf(db, id)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("a compute failure named like the job leaves the job's old notice alone", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      const first = run(db, store, "scrape", T0);
      store.rollupRun(first);
      const { id } = notice(db, first, "scrape", 0, T0 + 60_000);
      await tick(T0 + 60_000);
      store.startSpan({
        spanId: "compute-1",
        runId: "compute-1",
        name: "compute",
        kind: "tool",
        origin: "compute",
        sessionId: "voyage",
        jobName: "scrape",
        startedAt: T0 + HOUR,
      });
      store.endSpan("compute-1", { outcome: "error", endedAt: T0 + HOUR + 1000 });
      await tick(T0 + HOUR + 60_000);
      expect(acknowledgedOf(db, id)).toBe(0);
      expect(notifier.inbox().map((i) => i.runId)).toContain("compute-1");
      // A later one, past the quiet window, supersedes only its own.
      store.startSpan({
        spanId: "compute-2",
        runId: "compute-2",
        name: "compute",
        kind: "tool",
        origin: "compute",
        sessionId: "voyage",
        jobName: "scrape",
        startedAt: T0 + DAY,
      });
      store.endSpan("compute-2", { outcome: "error", endedAt: T0 + DAY + 1000 });
      await tick(T0 + DAY + 60_000);
      expect(acknowledgedOf(db, id)).toBe(0);
    } finally {
      db.close();
    }
  });

  test("an id of digits alone is the same id as a hex one", () => {
    expect(errorSignature("fatal: bad object 1234ab78")).toBe(
      errorSignature("fatal: bad object 12345678"),
    );
  });

  test("a span-only count says older failures may be missing, not that it covers a week", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      for (const [runId, at] of [
        ["s-1", T0],
        ["s-2", T0 + 9 * DAY],
      ] as const) {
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
        if (runId === "s-1") db.query("DELETE FROM activity_spans WHERE run_id = 's-1'").run();
      }
      expect(notifier.inbox()[0]!.body).toBe(
        "Failed 2 times in a row over 9 days. Activity keeps 7 days of detail, so older failures may be missing. Open to see the run.",
      );
    } finally {
      db.close();
    }
  });

  test("an item says when its job last failed", async () => {
    const { db, store, notifier } = setup();
    try {
      run(db, store, "scrape", T0);
      await notifier.tick(T0 + 60_000);
      run(db, store, "scrape", T0 + 3 * DAY);
      await notifier.tick(T0 + 3 * DAY + 60_000);
      expect(notifier.inbox()[0]!.lastFailedAt).toBe(T0 + 3 * DAY);
    } finally {
      db.close();
    }
  });
});

describe("review round 7 on #6381 (#5699)", () => {
  test("a temp path keeps its brackets and its turn-temp name through redaction", () => {
    expect(errorSignature("cannot open /tmp/loom[one]/a")).toBe(
      errorSignature("cannot open /tmp/loom[two]/b"),
    );
    expect(
      errorSignature(
        "cannot open /srv/state/turn-temp-0b7f6a3e-1c2d-4e5f-8a9b-c0d1e2f3a4b5/one.txt",
      ),
    ).toBe(
      errorSignature(
        "cannot open /srv/state/turn-temp-9c8d7e6f-5a4b-4c3d-8e2f-1a0b9c8d7e6f/two.txt",
      ),
    );
    // Credentials are still redacted, path or not.
    expect(errorSignature(`token sk-ant-${"x".repeat(24)}`)).toBe("token <redacted>");
  });

  test("a job-named failure with no cron_runs row of its own keeps its span streak", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      // A module named ui with a sync entry: its cron job shares the name.
      run(db, store, "ui-sync", T0, { status: "success", span: false });
      store.startSpan({
        spanId: "ui-sync-1:root",
        runId: "ui-sync-1",
        name: "cron ui-sync",
        kind: "cron",
        origin: "cron",
        jobName: "ui-sync",
        startedAt: T0 + HOUR,
      });
      store.endSpan("ui-sync-1:root", {
        outcome: "error",
        reason: "push rejected",
        endedAt: T0 + HOUR + 1000,
      });
      await tick(T0 + HOUR + 60_000);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["ui-sync-1"]);
      expect(pushes).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("telling a notice's run apart reads an index, never a whole table", () => {
    const db = createUiDb(":memory:");
    try {
      for (const sql of [
        `SELECT 1 FROM notification_intents WHERE tag = ? AND ${LEGACY_CRON_RUN}`,
        `SELECT ${LEGACY_RUN_START} FROM notification_intents WHERE tag = ?`,
      ]) {
        const plan = (
          db.query(`EXPLAIN QUERY PLAN ${sql}`).all("failure:scrape") as Array<{
            detail: string;
          }>
        ).map((r) => r.detail);
        expect(plan.filter((d) => /^SCAN (activity_run_rollups|activity_spans)\b/.test(d))).toEqual(
          [],
        );
        // A SEARCH by origin alone would still read every retained scheduled run (#6970).
        expect(
          plan.filter((d) => / activity_spans /.test(d)),
          "ROOT_SPAN_FOUND_BY_RUN",
        ).toEqual(["SEARCH activity_spans USING INDEX idx_activity_spans_run (run_id=?)"]);
      }
    } finally {
      db.close();
    }
  });
});

describe("review round 8 on #6381 (#5699)", () => {
  test("a module job's row just before a UI sync is not the sync's own row", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      // Within a second of it, so only the run's id tells them apart.
      run(db, store, "ui-sync", T0 + HOUR - 1000, { status: "success", span: false });
      store.startSpan({
        spanId: "ui-sync-1:root",
        runId: "ui-sync-1",
        name: "cron ui-sync",
        kind: "cron",
        origin: "cron",
        jobName: "ui-sync",
        startedAt: T0 + HOUR,
      });
      store.endSpan("ui-sync-1:root", {
        outcome: "error",
        reason: "push rejected",
        endedAt: T0 + HOUR + 1000,
      });
      await tick(T0 + HOUR + 60_000);
      expect(notifier.inbox().map((i) => i.runId)).toEqual(["ui-sync-1"]);
      expect(pushes).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("a success from a run that started before the item's latest failure still ends its outage", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      run(db, store, "scrape", T0);
      await tick(T0 + 60_000);
      notifier.acknowledgeAll();
      // B starts and runs long; C starts after it and fails first.
      db.query(
        "INSERT INTO cron_runs (job_name, started_at, status) VALUES ('scrape', ?, 'running')",
      ).run(T0 + DAY);
      run(db, store, "scrape", T0 + 2 * DAY);
      await tick(T0 + 2 * DAY + 60_000);
      // B succeeds.
      db.query(
        "UPDATE cron_runs SET status = 'success' WHERE job_name = 'scrape' AND started_at = ?",
      ).run(T0 + DAY);
      store.startSpan({
        spanId: "b:root",
        runId: "b",
        name: "cron scrape",
        kind: "cron",
        origin: "cron",
        jobName: "scrape",
        startedAt: T0 + DAY,
      });
      store.endSpan("b:root", { outcome: "success", endedAt: T0 + 2 * DAY + HOUR });
      await tick(T0 + 2 * DAY + 2 * HOUR);
      const before = pushes.length;
      run(db, store, "scrape", T0 + 3 * DAY);
      await tick(T0 + 3 * DAY + 60_000);
      // C and D are a new outage after B's success: a new item, raised.
      expect(notifier.inbox().map((i) => i.failures)).toEqual([2]);
      expect(pushes.length).toBe(before + 1);
    } finally {
      db.close();
    }
  });

  test("an acknowledgement covers the runs already started when the owner gave it", async () => {
    const { db, store, notifier, pushes, tick } = setup();
    try {
      run(db, store, "scrape", T0, { error: "exit code 1; stderr tail: the bow will not bend" });
      await tick(T0 + 60_000);
      // A changed failure is recorded, but the owner dismisses before the notifier sees it.
      run(db, store, "scrape", T0 + HOUR, {
        error: "exit code 2; stderr tail: the loom is unstrung",
      });
      const read = notifier.inbox()[0]!;
      expect(await notifier.acknowledge(read.id, read.version)).toBe(true);
      await tick(T0 + HOUR + 60_000);
      expect(notifier.inbox()).toHaveLength(0);
      expect(pushes).toHaveLength(1);
      // A change in a run that starts after the dismissal still reopens it.
      run(db, store, "scrape", T0 + 2 * DAY, {
        error: "exit code 3; stderr tail: the suitors feast",
      });
      await tick(T0 + 2 * DAY + 60_000);
      expect(pushes.map((p) => p.title).at(-1)).toBe("scrape is failing differently");
    } finally {
      db.close();
    }
  });

  test("a timestamp with colons inside a temp path is part of the path", () => {
    expect(errorSignature("cannot open /tmp/loom-2026-07-12T10:01:02Z/one")).toBe(
      errorSignature("cannot open /tmp/loom-2026-07-12T11:03:04Z/two"),
    );
  });
});

describe("review round 9 on #6381 (#5699)", () => {
  test("a span opened seconds after its cron_runs row still reads the whole streak", async () => {
    const { db, store, notifier, tick } = setup();
    try {
      for (let day = 0; day < 29; day++) run(db, store, "scrape", T0 + day * DAY, { span: false });
      run(db, store, "scrape", T0 + 29 * DAY, { spanDelay: 5200 });
      await tick(T0 + 29 * DAY + 60_000);
      expect(notifier.inbox().map((i) => i.failures)).toEqual([30]);
    } finally {
      db.close();
    }
  });
});

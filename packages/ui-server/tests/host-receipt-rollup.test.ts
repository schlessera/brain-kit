/**
 * A host maintenance receipt written before its run's root, or in a run that
 * never gets one, stays an owner diagnostic (#4350). The boot sweep closes a
 * receipt a stopped process left open, and must not make it the run.
 */
import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { handleQueryActivity, type ActivityQuery } from "@schlessera/brain-ui-sdk/server";
import { runActivityQuery } from "../src/activity/query";
import { createActivityStore } from "../src/activity/store";
import { recordMaintenanceReceipt } from "../src/brain/host-maintenance-receipts";
import type { AppEnv } from "../src/app-env";
import { createUiDb } from "../src/db/client";
import type { Principal } from "../src/db/principals";
import { createActivityRoutes } from "../src/routes/activity";
import { everyRun } from "./helpers/activity-viewer";

const receipts = {
  index_update: { generation: "loom-7", outcome: "complete", durationMs: 40 },
  startup_checkpoint_release: {
    turnId: "voyage-home",
    checkpointId: "ithaca",
    durationMs: 40,
    attempt: 1,
    outcome: "retry",
    at: Date.now(),
  },
  native_stage_deletion: {
    stage: "ithaca",
    checkpointId: "ithaca",
    durationMs: 40,
    attempt: 1,
    outcome: "retry",
    at: Date.now(),
    keeps: [],
    outputStagingBytes: 0,
  },
} as const;
const names = {
  index_update: "Index update",
  startup_checkpoint_release: "Startup checkpoint release",
  native_stage_deletion: "Native stage deletion",
} as const;

/** The process stops after the receipt's `startSpan`: its `endSpan` never commits. */
async function leaveOpen(db: ReturnType<typeof createUiDb>, kind: keyof typeof receipts) {
  const store = createActivityStore(db, { writer: "server-old" });
  await recordMaintenanceReceipt(
    { ...store, endSpan: () => true } as never,
    "voyage-home",
    kind,
    receipts[kind] as never,
    "chat-ithaca",
  );
}

for (const kind of Object.keys(receipts) as (keyof typeof receipts)[])
  test(`an orphaned ${kind} receipt never becomes a run`, async () => {
    const db = createUiDb(":memory:");
    try {
      await leaveOpen(db, kind);
      const store = createActivityStore(db, { writer: "server-new" });
      expect(store.sweepOwnOrphans(), "BOOT_SWEEP_CLOSES_THE_RECEIPT").toBe(1);

      expect(
        db.query("SELECT run_id, name FROM activity_run_rollups").all(),
        "NO_ROLLUP_IS_NAMED_AFTER_A_RECEIPT",
      ).toEqual([]);
      const ask = (query: ActivityQuery) =>
        runActivityQuery(db, store, query, everyRun("odysseus")) as Record<string, any>;
      expect(ask({ scope: "recent" }).finished, "RECENT_HAS_NO_RECEIPT_RUN").toEqual([]);
      expect(ask({ scope: "rollups" }).runs, "TOTALS_COUNT_NO_RECEIPT_RUN").toBe(0);
      const text = await handleQueryActivity({ scope: "run", runId: "voyage-home" }, {
        queryActivity: ask,
      } as never);
      expect(text, "RUN_SCOPE_KNOWS_NO_RECEIPT_RUN").toContain("unknown run voyage-home");
      expect(text).not.toContain(names[kind]);

      const app = new Hono<AppEnv>();
      app.use(async (c, next) => {
        c.set("principal", { id: "odysseus", kind: "owner" } as Principal);
        await next();
      });
      app.route("/", createActivityRoutes({ store, db, hostOwner: () => true }));
      const response = await app.request("/activity/runs/voyage-home");
      expect(response.status).toBe(200);
      const detail = (await response.json()) as { spans: any[]; events: any[] };
      expect(
        detail.spans.map((span) => span.name),
        "OWNER_HTTP_KEEPS_THE_RECEIPT",
      ).toEqual([names[kind]]);
      expect(detail.events.map((event) => event.eventType)).toEqual([kind]);
      expect(
        store.changesSince(0).some((change) => JSON.stringify(change).includes(names[kind])),
        "OWNER_STREAM_KEEPS_THE_RECEIPT",
      ).toBe(true);
    } finally {
      db.close();
    }
  });

test("a real root still names its run when a receipt was written first", async () => {
  const db = createUiDb(":memory:");
  try {
    await leaveOpen(db, "index_update");
    const before = createActivityStore(db, { writer: "server-old" });
    before.startSpan({
      spanId: "voyage-home:turn",
      parentSpanId: null,
      runId: "voyage-home",
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: "chat-ithaca",
    } as never);
    createActivityStore(db, { writer: "server-new" }).sweepOwnOrphans();
    expect(db.query("SELECT name, outcome FROM activity_run_rollups").all()).toEqual([
      { name: "invoke_agent", outcome: "interrupted" },
    ]);
  } finally {
    db.close();
  }
});

test.each(["the receipt", "the turn"])(
  "a run with %s damaged closes only after its repair, and never as the receipt",
  async (damaged) => {
    const db = createUiDb(":memory:");
    const reported: unknown[] = [];
    const log = { emit: (record: LogRecord) => void reported.push(record.attributes?.["run.id"]) };
    const sweep = () =>
      createActivityStore(db, {
        writer: "server-new",
        log: log as unknown as Logger,
      }).sweepOwnOrphans();
    const rollups = () =>
      db.query("SELECT run_id, name FROM activity_run_rollups ORDER BY run_id").all();
    const damage = (value: string | null) =>
      db
        .query(
          `UPDATE activity_spans SET input_tokens = ?
         WHERE run_id = 'voyage-home' AND (name = 'invoke_agent') = ?`,
        )
        .run(value, damaged === "the turn");
    try {
      await leaveOpen(db, "index_update");
      const before = createActivityStore(db, { writer: "server-old" });
      for (const runId of ["voyage-home", "aeolus"])
        before.startSpan({
          spanId: `${runId}:turn`,
          runId,
          name: "invoke_agent",
          kind: "turn",
          origin: "session",
          sessionId: "chat-ithaca",
        });
      expect(damage("unreadable").changes).toBe(1);
      sweep();
      expect(rollups(), "ONLY_THE_READABLE_RUN_CLOSES").toEqual([
        { run_id: "aeolus", name: "invoke_agent" },
      ]);
      expect(reported, "DAMAGED_RUN_IS_REPORTED").toContain("voyage-home");

      damage(null);
      expect(sweep(), "REPAIRED_RUN_IS_STILL_OPEN").toBe(2);
      expect(rollups(), "REPAIRED_RUN_KEEPS_ITS_NAME").toEqual([
        { run_id: "aeolus", name: "invoke_agent" },
        { run_id: "voyage-home", name: "invoke_agent" },
      ]);
    } finally {
      db.close();
    }
  },
);

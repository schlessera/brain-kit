/**
 * #6505: a turn's host-context record (which facts it resent, by key and byte
 * size, and why acknowledgement missed) is kept on the run's root span and
 * read back through the owner's run detail and window stats.
 */
import { expect, test } from "bun:test";
import { createTurnRecorder } from "../src/activity/recorder";
import { createActivityStore } from "../src/activity/store";
import { hostContext } from "../src/activity/host-context";
import { computeRuntimeStats } from "../src/activity/stats";
import { createActivityRoutes } from "../src/routes/activity";
import { createUiDb } from "../src/db/client";
import { asOwner, hostOwnerRule } from "./helpers/activity-viewer.js";

const SANDBOX_NOTE = "Odysseus may write under scratch; the journal is active.";

function recordTurn(
  store: ReturnType<typeof createActivityStore>,
  turnId: string,
  events: object[],
  origin?: "autonomous",
) {
  const recorder = createTurnRecorder(
    { store },
    { turnId, sessionId: "odyssey", ...(origin ? { origin } : {}) },
  );
  for (const event of events) recorder.observeActivity(event as never);
  recorder.finish("success");
}

test("each turn's record reaches its run detail and the window stats, keyed and sized only", async () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db, { writer: "test" });
    recordTurn(store, "first", [
      {
        kind: "host_context_resend",
        facts: [
          { key: "device", bytes: 301 },
          { key: "sandbox", bytes: 9_982 },
        ],
        missed: "no_transcript",
      },
      // A second report for the same turn never replaces the first.
      { kind: "host_context_resend", facts: [], missed: "text_differs" },
    ]);
    recordTurn(store, "second", [
      { kind: "host_context_resend", facts: [{ key: "device", bytes: 280 }] },
    ]);
    recordTurn(store, "third", [
      { kind: "host_context_resend", facts: [], missed: "worker_finish_failed" },
    ]);
    recordTurn(store, "fourth", [
      { kind: "host_context_resend", facts: [], missed: "transcript_refused" },
    ]);
    recordTurn(store, "silent", []);
    const app = asOwner(db, createActivityRoutes({ db, store, hostOwner: hostOwnerRule(db) }));
    const detail = await (await app.request("/activity/runs/first")).json();
    expect(detail.hostContext, "HOST_CONTEXT_RUN_DETAIL").toEqual({
      facts: [
        { key: "device", bytes: 301 },
        { key: "sandbox", bytes: 9_982 },
      ],
      missed: "no_transcript",
    });
    expect((await (await app.request("/activity/runs/second")).json()).hostContext).toEqual({
      facts: [{ key: "device", bytes: 280 }],
      missed: null,
    });
    expect(
      (await (await app.request("/activity/runs/silent")).json()).hostContext,
      "NO_RECORD_NO_FIELD",
    ).toBeUndefined();
    const stats = await (await app.request("/activity/stats")).json();
    expect(stats.window.hostContext, "HOST_CONTEXT_WINDOW_STATS").toEqual({
      scope: "retained_detail",
      observedRuns: 4,
      missed: { no_transcript: 1, text_differs: 0, worker_finish_failed: 1, transcript_refused: 1 },
      facts: [
        { key: "sandbox", turns: 1, bytes: 9_982 },
        { key: "device", turns: 2, bytes: 581 },
      ],
    });
    store.prune({
      now: Date.now() + 100,
      digestFloorAt: Date.now() + 100,
      detailRetentionMs: 0,
      hardCeilingMs: 0,
    });
    expect(computeRuntimeStats(db, { days: 30 }).window.hostContext?.observedRuns).toBe(0);
  } finally {
    db.close();
  }
});

test("a record that could carry fact text, an unknown reason or an autonomous run's record is not kept", () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db, { writer: "test" });
    const refused: [string, object][] = [
      ["text-key", { facts: [{ key: SANDBOX_NOTE, bytes: 56 }] }],
      ["text-field", { facts: [{ key: "sandbox", bytes: 56, value: SANDBOX_NOTE }] }],
      ["text-bytes", { facts: [{ key: "sandbox", bytes: SANDBOX_NOTE }] }],
      ["negative", { facts: [{ key: "sandbox", bytes: -1 }] }],
      ["reason", { facts: [], missed: SANDBOX_NOTE }],
      ["not-a-list", { facts: { sandbox: 56 } }],
    ];
    for (const [id, event] of refused)
      recordTurn(store, id, [{ kind: "host_context_resend", ...event }]);
    // `text-field` is copied field by field, so its extra value never lands.
    for (const [id] of refused) {
      const attrs = store.getSpan(`${id}:turn`)!.attrs;
      if (id === "text-field")
        expect(hostContext(attrs), "EXTRA_FIELD_DROPPED").toEqual({
          facts: [{ key: "sandbox", bytes: 56 }],
          missed: null,
        });
      else expect(hostContext(attrs), `REFUSED_${id}`).toBeUndefined();
      expect(JSON.stringify(store.snapshotRun(id)), "NO_FACT_TEXT_KEPT").not.toContain(
        SANDBOX_NOTE,
      );
    }
    recordTurn(
      store,
      "autonomous",
      [{ kind: "host_context_resend", facts: [{ key: "device", bytes: 3 }] }],
      "autonomous",
    );
    const autonomous = store.getSpan("autonomous:turn");
    expect(autonomous, "AUTONOMOUS_RUN_RECORDED").toBeDefined();
    expect(hostContext(autonomous!.attrs), "AUTONOMOUS_NOT_RECORDED").toBeUndefined();
  } finally {
    db.close();
  }
});

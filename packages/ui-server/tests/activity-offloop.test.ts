import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createActivityStore } from "../src/activity/store.js";
import { createOffloopActivityStore } from "../src/activity/store-writes.js";
import { createModelPricing, pricingCachePath } from "../src/pricing/model-pricing.js";
import * as probe from "./fixtures/write-worker-probe.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "activity-offloop-odysseus-")),
    brain = join(root, "brain"),
    path = join(root, "ui.db");
  mkdirSync(brain);
  const db = createUiDb(path),
    writer = openSqliteWriter(db);
  const store = createOffloopActivityStore(db, writer, {
    writer: "odysseus-server",
    pricingConfig: { brainPath: brain, enabled: true },
  });
  return {
    root,
    brain,
    db,
    writer,
    store,
    async close() {
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const root = (runId: string, model = "claude-sonnet-5-5") => ({
  spanId: `${runId}:root`,
  runId,
  name: "invoke_agent",
  kind: "turn" as const,
  origin: "session" as const,
  sessionId: "ithaca",
  attrs: {
    "brain.billing_mode": "api",
    "gen_ai.usage.per_model": { [model]: { inputTokens: 1000, outputTokens: 100 } },
  },
});

test("standalone writes commit on the worker in call order, unawaited", async () => {
  const f = fixture();
  try {
    expect(f.writer.offloop).toBe(true);
    void f.store.startSpan(root("voyage"));
    for (let index = 0; index < 30; index++)
      void f.store.appendEvent("voyage:root", "log", {
        index,
        port: index % 2 ? "Ithaca" : "Troy",
      });
    void f.store.endSpan("voyage:root", { outcome: "success" });
    await f.store.rollupRun("voyage");
    const snapshot = f.store.snapshotRun("voyage")!;
    expect(
      snapshot.events.map((event) => [
        event.eventIndex,
        (event.payload as { index: number }).index,
      ]),
      "ACTIVITY_OFFLOOP_WRITE_ORDER",
    ).toEqual(Array.from({ length: 30 }, (_, index) => [index, index]));
    expect(snapshot.spans[0]?.outcome, "ACTIVITY_OFFLOOP_TERMINAL_AFTER_EVENTS").toBe("success");
    expect(f.store.runRollup?.("voyage")?.runId).toBe("voyage");
  } finally {
    await f.close();
  }
});

test("a write inside the caller's transaction stays atomic with it", async () => {
  const f = fixture();
  try {
    const span = f.db.transaction(() => f.store.startSpan(root("kept")))();
    expect(
      (span as { spanId?: string }).spanId,
      "ACTIVITY_IN_TRANSACTION_WRITE_IS_SYNCHRONOUS",
    ).toBe("kept:root");
    expect(() =>
      f.db.transaction(() => {
        f.store.startSpan(root("rolled-back"));
        throw new Error("Scylla");
      })(),
    ).toThrow("Scylla");
    await f.writer.idle();
    expect(
      f.store.getSpan("rolled-back:root"),
      "ACTIVITY_IN_TRANSACTION_WRITE_ROLLS_BACK_WITH_CALLER",
    ).toBeNull();
    expect(f.store.getSpan("kept:root")?.spanId).toBe("kept:root");
  } finally {
    await f.close();
  }
});

test("clock defaults are taken at submission, not when the worker reaches the write", async () => {
  const f = fixture();
  try {
    const held = f.writer.channel(probe, { table: "odysseus_log" });
    await held.ready;
    const slow = held.call("slow", "Calypso", 300);
    const submitted = Date.now();
    const started = f.store.startSpan({
      spanId: "late:root",
      runId: "late",
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
    });
    await slow;
    await started;
    expect(
      f.store.getSpan("late:root")!.startedAt - submitted,
      "ACTIVITY_DEFAULT_CLOCK_AT_SUBMISSION",
    ).toBeLessThan(150);
  } finally {
    await f.close();
  }
});

test("worker rollups price like the app's store and follow a republished table", async () => {
  const f = fixture();
  const local = createUiDb(join(f.root, "local.db"));
  try {
    const sync = createActivityStore(local, {
      writer: "odysseus-local",
      pricing: createModelPricing({ brainPath: f.brain, enabled: true }),
    });
    for (const store of [sync, f.store]) {
      await store.startSpan(root("priced"));
      await store.endSpan("priced:root", { outcome: "success" });
      await store.rollupRun("priced");
    }
    const worker = f.store.runRollup?.("priced"),
      app = sync.runRollup?.("priced");
    expect(app?.effectiveCostUsd, "ACTIVITY_SNAPSHOT_PRICES_RUN").toBeGreaterThan(0);
    expect(worker?.effectiveCostUsd, "ACTIVITY_WORKER_PRICES_LIKE_APP").toBe(app!.effectiveCostUsd);
    // The app's refresh republishes the shared on-disk table.
    const cache = pricingCachePath(f.brain);
    mkdirSync(dirname(cache), { recursive: true });
    const rates = {
      "claude-sonnet-5-5": { input: 1e-3, output: 1e-3, cacheRead: null, cacheWrite: null },
    };
    writeFileSync(
      cache,
      JSON.stringify({
        version: 1,
        fetchedAt: Date.now(),
        litellm: { fetchedAt: Date.now(), rates },
        openrouter: { fetchedAt: Date.now(), rates },
      }),
    );
    await f.store.startSpan(root("republished"));
    await f.store.endSpan("republished:root", { outcome: "success" });
    await f.store.rollupRun("republished");
    expect(
      f.store.runRollup?.("republished")?.effectiveCostUsd,
      "ACTIVITY_WORKER_RELOADS_PUBLISHED_PRICING",
    ).toBeCloseTo(1.1, 6);
  } finally {
    local.close();
    await f.close();
  }
});

test("recorder batches session_info, tool_result, and finishRun into single off-loop commits", async () => {
  const { createTurnRecorder } = await import("../src/activity/recorder.js");
  const rootDir = mkdtempSync(join(tmpdir(), "activity-offloop-batch-"));
  const brain = join(rootDir, "brain");
  mkdirSync(brain);
  const db = createUiDb(join(rootDir, "ui.db"));
  const writer = openSqliteWriter(db);
  const calls: string[] = [];
  const countedWriter: typeof writer = {
    ...writer,
    channel(mod, opts, revive) {
      const ch = writer.channel(mod, opts, revive);
      return {
        ...ch,
        call: ((name: string, ...args: unknown[]) => {
          calls.push(name);
          return (ch.call as (n: string, ...a: unknown[]) => Promise<unknown>)(name, ...args);
        }) as typeof ch.call,
      };
    },
  };
  const store = createOffloopActivityStore(db, countedWriter, {
    writer: "odysseus-server",
    pricingConfig: { brainPath: brain, enabled: true },
  });
  try {
    const recorder = createTurnRecorder(
      { store },
      { turnId: "voyage-batch", sessionId: null, billingMode: "api" },
    );
    // session_info as first frame opens root with sessionId in 1 startSpan call (no patchSpan).
    recorder.observeFrame({ type: "session_info", sessionId: "ithaca", isNew: true });
    await recorder.settled();
    expect(calls, "RECORDER_SESSION_INFO_SINGLE_START_SPAN").toEqual(["startSpan"]);
    expect(store.getSpan("voyage-batch:turn")).toMatchObject({
      sessionId: "ithaca",
      attrs: expect.objectContaining({ "session.id": "ithaca" }),
    });

    // tool_use_start + tool_use_complete + tool_result: tool_result commits endSpan + tool_output in 1 call.
    calls.length = 0;
    recorder.observeFrame({ type: "tool_use_start", toolUseId: "tool-1", toolName: "Read" });
    recorder.observeFrame({
      type: "tool_use_complete",
      toolUseId: "tool-1",
      toolName: "Read",
      input: { file_path: "notes/ithaca.md" },
    });
    recorder.observeFrame({
      type: "tool_result",
      toolUseId: "tool-1",
      output: "Odysseus sailed home.",
      isError: false,
    });
    // Also open a second tool that stays unclosed until finish() to verify cascadeClose inside finishRun.
    recorder.observeFrame({ type: "tool_use_start", toolUseId: "tool-dangling", toolName: "Read" });
    await recorder.settled();
    expect(calls, "RECORDER_TOOL_RESULT_BATCHED_COMMIT").toEqual([
      "startSpan",
      "appendEvent",
      "completeToolSpan",
      "startSpan",
    ]);

    // finish() commits endSpan(root) + cascadeClose(runId) + rollupRun(runId) in 1 single worker call.
    calls.length = 0;
    recorder.observeFrame({
      type: "result",
      sessionId: "ithaca",
      outcome: "success",
      durationMs: 12,
      numTurns: 1,
      isError: false,
      costUsd: 0.01,
    });
    recorder.finish("success");
    await recorder.settled();
    expect(calls, "RECORDER_FINISH_SINGLE_COMMIT").toEqual(["finishRun"]);

    const snap = store.snapshotRun("voyage-batch")!;
    expect(snap.spans.find((s) => s.spanId === "voyage-batch:turn")?.outcome).toBe("success");
    expect(snap.spans.find((s) => s.spanId === "tool-1")?.outcome).toBe("success");
    expect(snap.spans.find((s) => s.spanId === "tool-dangling")?.outcome).toBe("cancelled");
    expect(
      snap.events.find((e) => e.spanId === "tool-1" && e.eventType === "tool_output")?.payload,
    ).toBe("Odysseus sailed home.");
    expect(store.runRollup?.("voyage-batch")).toMatchObject({
      runId: "voyage-batch",
      outcome: "success",
      spanCount: 3,
      costUsd: 0.01,
    });
  } finally {
    await writer.close();
    db.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("activity write worker skips pricing statSync on non-rollup procedures", async () => {
  const fs = await import("node:fs");
  const { spyOn } = await import("bun:test");
  const { setup } = await import("../src/activity/store-writes.js");
  const rootDir = mkdtempSync(join(tmpdir(), "activity-pricing-stat-"));
  const brain = join(rootDir, "brain");
  mkdirSync(brain);
  const db = createUiDb(join(rootDir, "ui.db"));
  const cachePath = pricingCachePath(brain);
  const statSpy = spyOn(fs, "statSync");
  try {
    const procs = setup(db, {
      writer: "odysseus-worker",
      pricing: { brainPath: brain, enabled: true },
    });
    const pricingStatCalls = () =>
      statSpy.mock.calls.filter(([path]) => String(path) === cachePath).length;
    statSpy.mockClear();
    procs.startSpan(root("no-stat"));
    procs.patchSpan("no-stat:root", { attrs: { "session.id": "ithaca" } });
    procs.appendEvent("no-stat:root", "note", { text: "Troy" });
    procs.endSpan("no-stat:root", { outcome: "success" });
    expect(pricingStatCalls(), "NON_ROLLUP_WRITES_SKIP_PRICING_STAT").toBe(0);
    procs.rollupRun("no-stat");
    expect(pricingStatCalls(), "ROLLUP_CHECKS_PRICING_STAT").toBeGreaterThan(0);
  } finally {
    statSpy.mockRestore();
    db.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("getActivityBatchOps does not inherit across Object.create wrappers", async () => {
  const { getActivityBatchOps } = await import("../src/activity/store-capabilities.js");
  const { orderedWrites } = await import("../src/activity/ordered-writes.js");
  const { createActivityStore } = await import("../src/activity/store.js");
  const rootDir = mkdtempSync(join(tmpdir(), "activity-batch-wrapper-"));
  const db = createUiDb(join(rootDir, "ui.db"));
  try {
    const base = createActivityStore(db, { writer: "odysseus-direct" });
    expect(getActivityBatchOps(base), "DIRECT_STORE_HAS_BATCH_OPS").toBeDefined();
    expect(
      getActivityBatchOps(orderedWrites(base, () => {}).store),
      "ORDERED_VIEW_OF_DIRECT_STORE_HAS_BATCH_OPS",
    ).toBeDefined();
    const wrapped = Object.create(base) as typeof base;
    expect(getActivityBatchOps(wrapped), "OBJECT_CREATE_WRAPPER_HAS_NO_BATCH_OPS").toBeUndefined();
    expect(
      getActivityBatchOps(orderedWrites(wrapped, () => {}).store),
      "ORDERED_VIEW_OF_WRAPPER_HAS_NO_BATCH_OPS",
    ).toBeUndefined();
  } finally {
    db.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

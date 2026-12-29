import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverActivitySnapshotSchema } from "@schlessera/brain-ui-sdk/schemas";
import { createActivityStore as createMirror } from "../../ui-react/src/stores/activity-state.js";
import { createUiDb } from "../src/db/client.js";
import { createActivityStore } from "../src/activity/store.js";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle.js";
import { createActivityRoutes } from "../src/routes/activity.js";
import { createActivityStream } from "../src/activity/stream.js";
import { MAX_WS_MESSAGE_BYTES } from "../src/ws/shrink.js";
import { asOwner, everyRun, hostOwnerRule } from "./helpers/activity-viewer.js";

const rootInput = (runId: string, at = 1000) => ({
  spanId: `root-${runId}`,
  runId,
  sessionId: "ithaca",
  name: "invoke_agent",
  kind: "turn" as const,
  origin: "session" as const,
  startedAt: at,
});

function connection(
  store: ReturnType<typeof createActivityStore>,
  stream = createActivityStream(store),
) {
  const mirror = createMirror({ api: {} } as Parameters<typeof createMirror>[0]),
    frames: any[] = [];
  const ws = {
    send(text: string) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_WS_MESSAGE_BYTES);
      const frame = JSON.parse(text);
      frames.push(frame);
      if (frame.type === "activity_snapshot")
        mirror.getState().applySnapshot(serverActivitySnapshotSchema.parse(frame));
      else mirror.getState().applyDelta(frame);
    },
  };
  return {
    mirror,
    frames,
    stream,
    ws,
    close() {
      mirror.dispose();
      stream.close();
    },
  };
}

test("bounded backend additions keep 100 MCP-heavy lifecycles in the existing snapshot envelope", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    pinned = Date.UTC(2026, 6, 12);
  for (let i = 0; i < 100; i++) {
    const life = createTurnLifecycle(
      store,
      `ithaca-${i}`,
      "ithaca",
      pinned + i,
      () => {},
      () => pinned + i,
    );
    life.mark("backendInvokedAt");
    for (let name = 0; name < 32; name++)
      life.startupTiming.missing(`mcp_connect:ithaca-${name}-${"x".repeat(190)}`);
    life.finish("success");
  }
  const client = connection(store);
  try {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    expect(client.frames, "BACKEND_ADDITIONS_FIT_ONE_LEGACY_FRAME").toHaveLength(1);
    expect(
      Object.keys(client.mirror.getState().lifecycles),
      "BOUNDED_BACKEND_SNAPSHOT_RETAINS_100_LIFECYCLES",
    ).toHaveLength(100);
    for (const life of Object.values(client.mirror.getState().lifecycles)) {
      expect(life.backendMissingEvidence, "BACKEND_MCP_NAME_BYTES_ARE_BOUNDED").toEqual([]);
      expect(life.backendEvidenceOmitted).toBe(32);
    }
    expect(client.frames[0].refetch).toBeUndefined();
    expect(client.frames[0].more).toBeUndefined();
  } finally {
    client.close();
    db.close();
  }
});

test("index snapshot cannot acknowledge another subscription's pending child or event", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  store.startSpan(rootInput("ithaca-run"));
  const client = connection(store);
  client.stream.handleSubscribe(
    client.ws,
    { type: "activity_subscribe", view: "session", sessionId: "ithaca" },
    "odysseus",
    false,
    everyRun("odysseus"),
  );
  store.startSpan({
    ...rootInput("ithaca-run"),
    spanId: "ithaca-child",
    parentSpanId: "root-ithaca-run",
    kind: "tool",
  });
  store.appendEvent("ithaca-child", "inspect_sail", "Ithaca evidence");
  try {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    expect(
      client.frames.at(-1).highWaterSeq["ithaca-run"],
      "INDEX_FLOOR_EXCLUDES_OMITTED_SUBSCRIPTIONS",
    ).toBe(1);
    client.stream.pump();
    expect(
      client.mirror.getState().spans["ithaca-run"]!["ithaca-child"],
      "INDEX_REPLAYS_PENDING_SUBSCRIPTIONS",
    ).toBeDefined();
    expect(client.mirror.getState().events["ithaca-child"]).toHaveLength(1);
  } finally {
    client.close();
    db.close();
  }
});

test("the existing client retains a later chunk's cached child because the first frame covers the whole scope", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  for (let i = 0; i < 101; i++) store.startSpan(rootInput(`ithaca-${i}`, 1000 + i));
  store.startSpan({
    ...rootInput("ithaca-0"),
    spanId: "ithaca-cached-child",
    parentSpanId: "root-ithaca-0",
    kind: "tool",
  });
  const client = connection(store);
  client.mirror.getState().applyDelta({
    type: "activity_delta",
    runId: "ithaca-0",
    seq: 1,
    span: { ...rootInput("ithaca-0") },
  });
  client.mirror.getState().applyDelta({
    type: "activity_delta",
    runId: "ithaca-0",
    seq: 2,
    span: {
      ...rootInput("ithaca-0"),
      spanId: "ithaca-cached-child",
      parentSpanId: "root-ithaca-0",
      kind: "tool",
    },
  });
  try {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    expect(client.frames).toHaveLength(2);
    for (const frame of client.frames)
      expect(
        Object.keys(frame.highWaterSeq),
        "EVERY_LEGACY_CHUNK_CARRIES_THE_WHOLE_SCOPE",
      ).toHaveLength(101);
    expect(
      client.mirror.getState().spans["ithaca-0"]!["ithaca-cached-child"],
      "PREVIOUS_CLIENT_RETAINS_CACHED_CHILD",
    ).toBeDefined();
    expect(Object.keys(client.mirror.getState().spans)).toHaveLength(101);
  } finally {
    client.close();
    db.close();
  }
});

test("a 420000-byte span still arrives in full through the existing wire shape", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    evidence = "x".repeat(420_000);
  store.startSpan({ ...rootInput("ithaca-run"), attrs: { evidence } });
  const client = connection(store);
  try {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    expect(client.frames[0].spans, "EXISTING_WIRE_DELIVERS_FITTING_RECORD").toHaveLength(1);
    expect(
      client.mirror.getState().spans["ithaca-run"]!["root-ithaca-run"]!.attrs?.evidence,
      "EXISTING_WIRE_RETAINS_FITTING_RECORD",
    ).toBe(evidence);
    expect(client.frames[0].refetch).toBeUndefined();
    expect(client.frames[0].more).toBeUndefined();
  } finally {
    client.close();
    db.close();
  }
});

test("REST uses the scoped atomic reader when the single lifecycle reader is unavailable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-scoped-rest-")),
    path = join(dir, "ui.db");
  const routeDb = createUiDb(path),
    storeDb = createUiDb(path),
    store = createActivityStore(storeDb);
  const life = createTurnLifecycle(
    store,
    "ithaca-rest-scoped",
    "ithaca",
    1000,
    () => {},
    () => 1200,
  );
  life.finish("success");
  let scopedReads = 0;
  const view = {
    ...store,
    lifecycleSnapshot: undefined,
    snapshotLifecycles(scope: Parameters<NonNullable<typeof store.snapshotLifecycles>>[0]) {
      scopedReads++;
      expect(scope).toEqual({ turnId: "ithaca-rest-scoped" });
      return store.snapshotLifecycles!(scope);
    },
    lifecycle() {
      throw new Error("REST must use the available atomic reader");
    },
  };
  try {
    const response = await asOwner(
      routeDb,
      createActivityRoutes({ db: routeDb, store: view, hostOwner: hostOwnerRule(routeDb) }),
    ).request("/activity/runs/ithaca-rest-scoped");
    const detail = await response.json();
    expect(response.status, "REST_SCOPED_ATOMIC_FALLBACK_SUCCEEDS").toBe(200);
    expect(scopedReads).toBe(1);
    expect(detail.lifecycle.outcome).toBe("success");
    expect(detail.lifecycleSeq, "REST_SCOPED_ATOMIC_FALLBACK_PRESERVES_SEQUENCE").toBe(2);
  } finally {
    routeDb.close();
    storeDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy REST reads its sequence before the row through the store connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-lifecycle-connections-")),
    path = join(dir, "ui.db");
  const routeDb = createUiDb(path),
    storeDb = createUiDb(path),
    store = createActivityStore(storeDb);
  const life = createTurnLifecycle(
    store,
    "ithaca-rest-race",
    "ithaca",
    1000,
    () => {},
    () => 1200,
  );
  const reads: string[] = [];
  const legacy = {
    ...store,
    lifecycleSnapshot: undefined,
    snapshotLifecycles: undefined,
    runHighWaterSeq(id: string) {
      reads.push("sequence");
      return store.runHighWaterSeq(id);
    },
    lifecycle(id: string) {
      reads.push("row");
      const row = store.lifecycle(id);
      life.finish("success");
      return row;
    },
  };
  try {
    const response = await asOwner(
      routeDb,
      createActivityRoutes({ db: routeDb, store: legacy, hostOwner: hostOwnerRule(routeDb) }),
    ).request("/activity/runs/ithaca-rest-race");
    const detail = await response.json();
    expect(detail.lifecycle.endedAt).toBeNull();
    expect(detail.lifecycleSeq, "LEGACY_REST_FLOOR_PRECEDES_RACING_COMPLETION").toBe(1);
    expect(reads, "LEGACY_REST_READS_SEQUENCE_BEFORE_ROW").toEqual(["sequence", "row"]);
    expect(store.lifecycle("ithaca-rest-race")!.endedAt).toBe(1200);
  } finally {
    routeDb.close();
    storeDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a prior store's terminal lifecycle replaces running at sequence 1 after one REST fetch", async () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  const life = createTurnLifecycle(
    store,
    "ithaca-rest-terminal",
    "ithaca",
    1000,
    () => {},
    () => 1200,
  );
  const prior = { ...store, lifecycleSnapshot: undefined, snapshotLifecycles: undefined };
  const mirror = createMirror({ api: {} } as Parameters<typeof createMirror>[0]);
  try {
    const running = store.lifecycle("ithaca-rest-terminal")!;
    mirror.getState().applyDelta({
      type: "activity_delta",
      runId: running.lifecycleId,
      seq: 1,
      lifecycle: running,
    });
    expect(mirror.getState().lifecycles[running.turnId]!.outcome).toBeNull();
    life.finish("success");
    const response = await asOwner(
      db,
      createActivityRoutes({ db, store: prior, hostOwner: hostOwnerRule(db) }),
    ).request("/activity/runs/ithaca-rest-terminal");
    expect(response.status).toBe(200);
    const detail = await response.json();
    // Apply the same lifecycle projection and missing-sequence default as RunDetail.
    mirror.getState().applySnapshot({
      type: "activity_snapshot",
      view: "run",
      runId: running.turnId,
      spans: [],
      events: [],
      lifecycles: [detail.lifecycle],
      highWaterSeq: { [detail.lifecycle.lifecycleId]: detail.lifecycleSeq ?? 0 },
    });
    expect(
      mirror.getState().lifecycles[running.turnId]!.outcome,
      "LEGACY_REST_TERMINAL_REPLACES_RUNNING_MIRROR",
    ).toBe("success");
    expect(detail.lifecycleSeq, "LEGACY_REST_PRESERVES_TERMINAL_SEQUENCE").toBe(2);
  } finally {
    mirror.dispose();
    db.close();
  }
});

test("a lifecycle watermark cannot overtake its record when a writer commits during subscription", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  const life = createTurnLifecycle(
    store,
    "ithaca-race",
    "ithaca",
    1000,
    () => {},
    () => 1100,
  );
  const view = {
    ...store,
    snapshotLifecycles: undefined,
    lifecycles(...args: Parameters<typeof store.lifecycles>) {
      const rows = store.lifecycles(...args);
      life.recordHostEvent("follow_up", "odysseus");
      return rows;
    },
  };
  const stream = createActivityStream(view),
    mirror = createMirror({ api: {} } as Parameters<typeof createMirror>[0]);
  const ws = {
    send(text: string) {
      const frame = JSON.parse(text);
      if (frame.type === "activity_snapshot")
        mirror.getState().applySnapshot(serverActivitySnapshotSchema.parse(frame));
      else mirror.getState().applyDelta(frame);
    },
  };
  try {
    stream.handleSubscribe(
      ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(
      mirror.getState().lifecycles["ithaca-race"]!.hostEvents,
      "LIFECYCLE_FLOOR_CANNOT_ACK_UNSEEN_DATA",
    ).toEqual([{ kind: "follow_up", principalId: "odysseus", observedAt: 1100 }]);
  } finally {
    mirror.dispose();
    stream.close();
    db.close();
  }
});

test("root-only index reads return their full consistent floor without loading child payloads", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  try {
    store.startSpan(rootInput("ithaca-run"));
    store.startSpan({
      ...rootInput("ithaca-run"),
      spanId: "ithaca-child",
      parentSpanId: "root-ithaca-run",
      kind: "tool",
    });
    store.appendEvent("ithaca-child", "tool_output", "Ithaca evidence");
    const snapshot = store.snapshotRun("ithaca-run", true)!;
    expect(snapshot.spans.map((span) => span.spanId)).toEqual(["root-ithaca-run"]);
    expect(snapshot.events).toEqual([]);
    expect(snapshot.highWaterSeq, "INDEX_READ_RETURNS_FULL_CONSISTENT_FLOOR").toBe(3);
    expect(snapshot.changeCursor).toBe(store.latestChangeCursor());
  } finally {
    db.close();
  }
});

test("a clipped lifecycle snapshot replays complete records through the existing delta protocol", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    pinned = Date.UTC(2026, 6, 12);
  for (let i = 0; i < 100; i++) {
    const life = createTurnLifecycle(
      store,
      `ithaca-retained-${i}`,
      "ithaca",
      pinned + i,
      () => {},
      () => pinned + i,
    );
    for (let step = 0; step < 50; step++)
      life.timer("journal")(`inspect-${step}-${"x".repeat(60)}`)();
    life.finish("success");
  }
  let historyReads = 0;
  const client = connection({
    ...store,
    changesSince(...args: Parameters<typeof store.changesSince>) {
      historyReads++;
      return store.changesSince(...args);
    },
    lifecycleChangesSince(...args: Parameters<typeof store.lifecycleChangesSince>) {
      historyReads++;
      return store.lifecycleChangesSince(...args);
    },
  });
  try {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    expect(client.frames[0].lifecycles.length).toBeLessThan(100);
    expect(
      Object.values(client.frames[0].highWaterSeq),
      "LIFECYCLE_REPAIR_FLOOR_PRECEDES_PAIRED_SEQUENCE",
    ).toEqual(Array(100).fill(1));
    expect(historyReads, "LIFECYCLE_REPAIR_DOES_NOT_SCAN_HISTORY").toBe(0);
    expect(
      client.frames.filter((frame) => frame.type === "activity_delta" && frame.lifecycle),
      "MISSING_LIFECYCLES_REPAIR_WITHOUT_PUMP",
    ).toHaveLength(100);
    client.stream.pump();
    const records = Object.values(client.mirror.getState().lifecycles);
    expect(records, "CLIPPED_LIFECYCLES_REPLAY_WITHOUT_NEW_WRITES").toHaveLength(100);
    expect(
      records.every((record) => record.subPhases?.length === 50),
      "REPLAY_RESTORES_COMPLETE_LIFECYCLE_STEPS",
    ).toBe(true);
  } finally {
    client.close();
    db.close();
  }
});

test("index reconnect after a live child delta accepts root updates already passed by the pump", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  store.startSpan(rootInput("ithaca-reconnect"));
  const stream = createActivityStream(store),
    first = connection(store, stream),
    other = connection(store, stream);
  try {
    for (const client of [first, other])
      stream.handleSubscribe(
        client.ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
    store.startSpan({
      ...rootInput("ithaca-reconnect"),
      spanId: "ithaca-live-child",
      parentSpanId: "root-ithaca-reconnect",
      kind: "tool",
    });
    stream.pump();
    expect(first.mirror.getState().deltaSeq["ithaca-reconnect"]).toBe(2);
    stream.dropConnection(first.ws);
    first.mirror.getState().resetSubscriptions();
    first.mirror.getState().bumpConnectionEpoch();
    store.patchSpan("root-ithaca-reconnect", { attrs: { evidence: "updated Ithaca evidence" } });
    stream.pump();
    const otherCount = other.frames.length;
    stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(
      first.mirror.getState().spans["ithaca-reconnect"]!["root-ithaca-reconnect"]!.attrs?.evidence,
      "RECONNECT_INDEX_ACCEPTS_ALREADY_PASSED_UPDATE",
    ).toBe("updated Ithaca evidence");
    expect(first.mirror.getState().spans["ithaca-reconnect"]!["ithaca-live-child"]).toBeDefined();
    expect(other.frames.length, "INDEX_RECONNECT_DOES_NOT_REPLAY_TO_OTHER_SOCKET").toBe(otherCount);
  } finally {
    first.close();
    other.close();
    db.close();
  }
});

test("legacy lifecycle reconnect after a live delta accepts the terminal state already passed by the pump", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  let now = 1000;
  const life = createTurnLifecycle(
    store,
    "ithaca-legacy-reconnect",
    "ithaca",
    now,
    () => {},
    () => now,
  );
  const legacy = { ...store, lifecycleSnapshot: undefined, snapshotLifecycles: undefined },
    stream = createActivityStream(legacy);
  const first = connection(legacy, stream),
    other = connection(legacy, stream);
  try {
    for (const client of [first, other])
      stream.handleSubscribe(
        client.ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
    now = 1100;
    life.recordHostEvent("follow_up", "odysseus");
    stream.pump();
    expect(first.mirror.getState().deltaSeq["lifecycle:ithaca-legacy-reconnect"]).toBe(2);
    stream.dropConnection(first.ws);
    first.mirror.getState().resetSubscriptions();
    first.mirror.getState().bumpConnectionEpoch();
    now = 1200;
    life.finish("success");
    stream.pump();
    const otherCount = other.frames.length;
    stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(
      first.mirror.getState().lifecycles["ithaca-legacy-reconnect"]!.outcome,
      "LEGACY_RECONNECT_ACCEPTS_PASSED_TERMINAL",
    ).toBe("success");
    expect(other.frames.length, "LEGACY_RECONNECT_DOES_NOT_REPLAY_TO_OTHER_SOCKET").toBe(
      otherCount,
    );
  } finally {
    first.close();
    other.close();
    db.close();
  }
});

test("legacy reconnect reads its sequence before a row that can race with terminal commit", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    life = createTurnLifecycle(
      store,
      "ithaca-legacy-race",
      "ithaca",
      1000,
      () => {},
      () => 1200,
    );
  let completeOnRead = false;
  const legacy = {
    ...store,
    lifecycleSnapshot: undefined,
    snapshotLifecycles: undefined,
    lifecycle(id: string) {
      const row = store.lifecycle(id);
      if (completeOnRead) {
        completeOnRead = false;
        life.finish("success");
      }
      return row;
    },
  };
  const stream = createActivityStream(legacy),
    first = connection(legacy, stream),
    other = connection(legacy, stream);
  try {
    for (const client of [first, other])
      stream.handleSubscribe(
        client.ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
    life.recordHostEvent("follow_up", "odysseus");
    stream.pump();
    expect(first.mirror.getState().deltaSeq["lifecycle:ithaca-legacy-race"]).toBe(2);
    stream.dropConnection(first.ws);
    completeOnRead = true;
    stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(
      first.mirror.getState().lifecycles["ithaca-legacy-race"]!.outcome,
      "LEGACY_PREFIX_DOES_NOT_ACK_UNSEEN_TERMINAL",
    ).toBe("success");
    expect(
      first.frames.filter((frame) => frame.type === "activity_snapshot").at(-1).highWaterSeq[
        "lifecycle:ithaca-legacy-race"
      ],
      "LEGACY_FALLBACK_FLOOR_IS_NOT_BELOW_DELIVERED",
    ).toBe(2);
  } finally {
    first.close();
    other.close();
    db.close();
  }
});

test("a clipped lifecycle reconnect repairs only that socket without rewinding unrelated history", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    pinned = Date.UTC(2026, 6, 12);
  store.startSpan(rootInput("ithaca-old-finished"));
  store.endSpan("root-ithaca-old-finished", { outcome: "success", endedAt: 1200 });
  const stream = createActivityStream(store),
    first = connection(store, stream),
    other = connection(store, stream);
  try {
    for (const client of [first, other])
      stream.handleSubscribe(
        client.ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
    for (let i = 0; i < 100; i++) {
      const life = createTurnLifecycle(
        store,
        `ithaca-socket-${i}`,
        "ithaca",
        pinned + i,
        () => {},
        () => pinned + i,
      );
      for (let step = 0; step < 50; step++)
        life.timer("journal")(`inspect-${step}-${"x".repeat(60)}`)();
      life.finish("success");
    }
    stream.pump();
    expect(first.mirror.getState().deltaSeq["lifecycle:ithaca-socket-0"]).toBe(2);
    stream.dropConnection(first.ws);
    first.mirror.getState().resetSubscriptions();
    first.mirror.getState().bumpConnectionEpoch();
    const firstCount = first.frames.length,
      otherCount = other.frames.length;
    stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(other.frames.length, "LIFECYCLE_REPAIR_IS_PRIVATE_TO_SUBSCRIBING_SOCKET").toBe(
      otherCount,
    );
    expect(other.mirror.getState().spans["ithaca-old-finished"]).toBeUndefined();
    const repairs = first.frames
      .slice(firstCount)
      .filter((frame) => frame.type === "activity_delta" && frame.lifecycle);
    expect(repairs, "EVERY_CLIPPED_LIFECYCLE_HAS_ITS_OWN_REPAIR_DELTA").toHaveLength(100);
    expect(
      repairs.every((frame) => frame.seq === 2 && frame.lifecycle.subPhases.length === 50),
      "LIFECYCLE_REPAIR_USES_ITS_PAIRED_SEQUENCE",
    ).toBe(true);
    expect(
      Object.values(first.mirror.getState().lifecycles).every(
        (record) => record.subPhases?.length === 50,
      ),
    ).toBe(true);
    stream.dropConnection(first.ws);
    const beforeSlim = first.frames.length;
    stream.handleSubscribe(
      first.ws,
      {
        type: "activity_subscribe",
        view: "session",
        sessionId: "ithaca",
        includeLifecycleSubPhases: false,
      },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    const slimRecords = first.frames
      .slice(beforeSlim)
      .flatMap((f) => f.lifecycles ?? [f.lifecycle]);
    expect(slimRecords).toHaveLength(100);
    expect(slimRecords.every((life) => !("subPhases" in life) && !("openSubPhases" in life))).toBe(
      true,
    );
    expect(other.frames).toHaveLength(otherCount);
  } finally {
    first.close();
    other.close();
    db.close();
  }
});

test("index reconnect includes pending changes committed during its root read", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  store.startSpan(rootInput("ithaca-read-race"));
  let writeDuringRead = false;
  const view = {
    ...store,
    snapshotRun(...args: Parameters<typeof store.snapshotRun>) {
      if (args[1] && writeDuringRead) {
        writeDuringRead = false;
        store.startSpan({
          ...rootInput("ithaca-read-race"),
          spanId: "ithaca-racing-child",
          parentSpanId: "root-ithaca-read-race",
          kind: "tool",
        });
        store.patchSpan("root-ithaca-read-race", { attrs: { evidence: "current Ithaca root" } });
      }
      return store.snapshotRun(...args);
    },
  };
  const stream = createActivityStream(view),
    first = connection(view, stream),
    other = connection(view, stream);
  try {
    for (const client of [first, other])
      stream.handleSubscribe(
        client.ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
    store.startSpan({
      ...rootInput("ithaca-read-race"),
      spanId: "ithaca-seen-child",
      parentSpanId: "root-ithaca-read-race",
      kind: "tool",
    });
    stream.pump();
    expect(first.mirror.getState().deltaSeq["ithaca-read-race"]).toBe(2);
    stream.dropConnection(first.ws);
    writeDuringRead = true;
    const otherCount = other.frames.length;
    stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(
      first.mirror.getState().spans["ithaca-read-race"]!["ithaca-racing-child"],
      "INDEX_PENDING_READ_FOLLOWS_ROOT_SNAPSHOT",
    ).toBeDefined();
    expect(other.frames.length).toBe(otherCount + 2);
  } finally {
    first.close();
    other.close();
    db.close();
  }
});

test("index reconnect accounts for the full pending tail across change batches", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  store.startSpan(rootInput("ithaca-pending-batches"));
  store.startSpan(rootInput("ithaca-other-run"));
  const stream = createActivityStream(store),
    first = connection(store, stream),
    other = connection(store, stream);
  try {
    for (const client of [first, other])
      stream.handleSubscribe(
        client.ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
    store.startSpan({
      ...rootInput("ithaca-pending-batches"),
      spanId: "ithaca-seen-child",
      parentSpanId: "root-ithaca-pending-batches",
      kind: "tool",
    });
    stream.pump();
    expect(first.mirror.getState().deltaSeq["ithaca-pending-batches"]).toBe(2);
    stream.dropConnection(first.ws);
    for (let i = 0; i < 250; i++)
      store.patchSpan("root-ithaca-other-run", { attrs: { progress: i } });
    store.startSpan({
      ...rootInput("ithaca-pending-batches"),
      spanId: "ithaca-late-child",
      parentSpanId: "root-ithaca-pending-batches",
      kind: "tool",
    });
    const otherCount = other.frames.length;
    stream.handleSubscribe(
      first.ws,
      { type: "activity_subscribe", view: "index" },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    stream.pump();
    expect(
      first.mirror.getState().spans["ithaca-pending-batches"]!["ithaca-late-child"],
      "INDEX_PENDING_TAIL_COVERS_EVERY_BATCH",
    ).toBeDefined();
    expect(other.frames.length).toBe(otherCount + 251);
  } finally {
    first.close();
    other.close();
    db.close();
  }
});

for (const [ids, letter] of [
  ["ASCII", "i"],
  ["multi-byte", "Ἰ"],
  ["escaped", "\u0001"],
] as const)
  test(`1000 open roots with the longest ${ids} IDs stay below the frame cap and keep cached children`, () => {
    const db = createUiDb(":memory:"),
      store = createActivityStore(db);
    const long = (name: string) => name.padEnd(256, letter);
    const root = (i: number) => ({
      ...rootInput(long(`run-${i}-`), 1000 + i),
      spanId: long(`root-${i}-`),
      sessionId: long("ithaca-"),
    });
    const child = (i: number) => ({
      ...root(i),
      spanId: long(`child-${i}-`),
      parentSpanId: root(i).spanId,
      kind: "tool" as const,
    });
    for (let i = 0; i < 1000; i++) store.startSpan(root(i));
    for (const i of [0, 999]) store.startSpan(child(i));
    createTurnLifecycle(store, "turn-ithaca", long("ithaca-"), 1000, () => {});
    // This root's row is gone when it is read; its floor still arrives.
    const read = store.snapshotRun;
    store.snapshotRun = (runId, ...rest) => {
      const snap = read(runId, ...rest);
      return snap && runId === root(5).runId ? { ...snap, spans: [] } : snap;
    };
    const client = connection(store);
    const sizes: number[] = [];
    const ws = {
      send(text: string) {
        sizes.push(Buffer.byteLength(text));
        client.ws.send(text);
      },
    };
    const held = (i: number, seq: number, span: ReturnType<typeof root | typeof child>) =>
      client.mirror
        .getState()
        .applyDelta({ type: "activity_delta", runId: root(i).runId, seq, span });
    for (const i of [0, 5, 999, 1000]) {
      held(i, 1, root(i));
      held(i, 2, child(i));
    }
    try {
      client.stream.handleSubscribe(
        ws,
        { type: "activity_subscribe", view: "index" },
        "odysseus",
        false,
        everyRun("odysseus"),
      );
      expect(Math.max(...sizes), "NO_FRAME_ABOVE_THE_CAP").toBeLessThanOrEqual(
        MAX_WS_MESSAGE_BYTES,
      );
      const state = client.mirror.getState();
      expect(client.frames.map((frame) => Boolean(frame.append))).toEqual(
        client.frames.map((_, index) => index > 0),
      );
      const open = Array.from({ length: 1000 }, (_, i) => root(i).runId);
      expect(Object.keys(state.spans).sort(), "EVERY_OPEN_RUN_AND_NO_GHOST").toEqual(
        [...open].sort(),
      );
      for (const i of [0, 5, 999])
        expect(
          state.spans[root(i).runId]![child(i).spanId],
          "CONTINUATION_KEEPS_CACHED_CHILDREN",
        ).toBeDefined();
      for (const frame of client.frames)
        for (const span of frame.spans)
          expect(frame.highWaterSeq, "A_ROW_ARRIVES_WITH_ITS_FLOOR").toHaveProperty([span.runId]);
      expect(state.lifecycles["turn-ithaca"]).toBeDefined();
      expect(state.highWater["lifecycle:turn-ithaca"], "EVERY_FLOOR_ARRIVES").toBeGreaterThan(0);
    } finally {
      client.close();
      db.close();
    }
  });

for (const clip of [false, true])
  test(
    "span and event continuations keep only the paired floors " +
      (clip ? "when the base clips a lifecycle" : "with the lifecycle on the base"),
    () => {
      const db = createUiDb(":memory:"),
        store = createActivityStore(db);
      const at = Date.UTC(2026, 6, 12),
        run = "ithaca";
      store.startSpan(rootInput(run, at));
      for (let i = 0; i < 101; i++) {
        store.startSpan({
          ...rootInput(run, at + i),
          spanId: "sail-" + i,
          parentSpanId: "root-ithaca",
          kind: "tool",
        });
        const note = clip && i < 100 ? "π".repeat(2000) : "Ithaca";
        store.appendEvent("root-ithaca", "inspect_sail", { a: note, b: note, c: note }, at + i);
      }
      const life = createTurnLifecycle(
        store,
        run,
        run,
        at,
        () => {},
        () => at,
      );
      for (let i = 0; i < 50; i++) life.timer("journal")("inspect-" + i)();
      life.finish("success");
      const pair = store.lifecycleSnapshot!(run)!;
      const stream = createActivityStream(store),
        first = connection(store, stream),
        second = connection(store, stream);
      const subscribe = (client: typeof first) =>
        stream.handleSubscribe(
          client.ws,
          { type: "activity_subscribe", view: "session", sessionId: run },
          "odysseus",
          false,
          everyRun("odysseus"),
        );
      try {
        subscribe(second);
        stream.pump();
        const seen = second.frames.length;
        subscribe(first);
        const snapshots = first.frames.filter((f) => f.type === "activity_snapshot");
        expect(snapshots).toHaveLength(3);
        const [base, spans, events] = snapshots;
        expect(spans.spans).toHaveLength(2);
        expect(events.events).toHaveLength(1);
        expect(base.lifecycles).toHaveLength(1);
        for (const append of [spans, events]) {
          expect(append.append).toBe(true);
          expect("lifecycles" in append).toBe(false);
        }
        for (const snapshot of snapshots)
          expect(snapshot.highWaterSeq).toEqual({
            ithaca: store.runHighWaterSeq(run),
            "lifecycle:ithaca": pair.highWaterSeq - (clip ? 1 : 0),
          });
        const repairs = first.frames.filter((f) => f.type === "activity_delta");
        if (clip) {
          expect(base.lifecycles[0].subPhases.length).toBeLessThan(50);
          expect(repairs).toEqual([
            {
              type: "activity_delta",
              runId: "lifecycle:ithaca",
              seq: pair.highWaterSeq,
              lifecycle: pair.lifecycle,
            },
          ]);
        } else {
          expect(repairs).toHaveLength(0);
          expect(Object.keys(first.mirror.getState().spans.ithaca!)).toHaveLength(102);
          expect(first.mirror.getState().events["root-ithaca"]).toHaveLength(101);
        }
        expect(first.mirror.getState().lifecycles.ithaca).toEqual(pair.lifecycle!);
        stream.pump();
        expect(second.frames).toHaveLength(seen);
        expect(first.frames).toHaveLength(3 + Number(clip));
      } finally {
        first.close();
        second.close();
        db.close();
      }
    },
  );

test("slim snapshots and deltas use the union per socket, replacing options by scope", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  const runId = "ithaca-turn",
    sessionId = "ithaca";
  store.startSpan(rootInput(runId));
  store.startSpan({
    ...rootInput(runId),
    spanId: "sail",
    kind: "tool",
    parentSpanId: "root-ithaca-turn",
  });
  store.appendEvent("sail", "tool_input", "trim");
  const life = createTurnLifecycle(
    store,
    runId,
    sessionId,
    1000,
    () => {},
    () => 1100,
  );
  life.timer("journal")("sails")();
  life.mark("backendInvokedAt");
  const stream = createActivityStream(store),
    slim = connection(store, stream),
    full = connection(store, stream);
  const session = { type: "activity_subscribe", view: "session", sessionId } as const;
  const light = { ...session, includePayloads: false, includeLifecycleSubPhases: false };
  const sub = (client: typeof slim, msg: Parameters<typeof stream.handleSubscribe>[1]) => {
    stream.handleSubscribe(client.ws, msg, "odysseus", false, everyRun("odysseus"));
    return client.frames.at(-1);
  };
  try {
    expect(sub(full, session).events).toHaveLength(1);
    expect(sub(slim, light).events).toHaveLength(0);
    expect(slim.frames.at(-1).lifecycles[0]).not.toHaveProperty("subPhases");
    expect(sub(slim, { ...session, includeLifecycleSubPhases: false }).events).toHaveLength(1);
    expect(sub(slim, { ...session, includePayloads: false }).lifecycles[0].subPhases).toHaveLength(
      1,
    );
    sub(slim, light);
    store.appendEvent("sail", "tool_output", "done");
    store.appendEvent("sail", "note", "weather");
    life.finish("success");
    stream.pump();
    expect(slim.frames.filter((f) => f.payloadSpanId).map((f) => f.payloadSpanId)).toEqual([
      "sail",
    ]);
    expect(full.frames.some((f) => f.payloadSpanId)).toBe(false);
    expect(slim.frames.filter((f) => f.event).map((f) => f.event.eventType)).toEqual(["note"]);
    expect(full.frames.filter((f) => f.event).map((f) => f.event.eventType)).toEqual([
      "tool_output",
      "note",
    ]);
    expect(slim.frames.at(-1).lifecycle).not.toHaveProperty("subPhases");
    expect(full.frames.at(-1).lifecycle.subPhases).toHaveLength(1);
    sub(slim, { type: "activity_subscribe", view: "run", runId });
    store.appendEvent("sail", "tool_output", "wind");
    const union = sub(slim, light);
    expect(union.events.at(-1).payload).toBe("wind");
    expect(union.lifecycles[0].subPhases).toHaveLength(1);
    stream.pump();
    expect(slim.mirror.getState().events.sail?.map((e) => e.payload)).toEqual([
      "trim",
      "done",
      "weather",
      "wind",
    ]);
    stream.handleUnsubscribe(slim.ws, { type: "activity_unsubscribe", view: "run", runId });
    sub(slim, { type: "activity_subscribe", view: "index", rootsOnly: true });
    const from = slim.frames.length;
    store.appendEvent("sail", "tool_input", "mast");
    store.appendEvent("sail", "note", "waves");
    stream.pump();
    expect(slim.frames.slice(from).map((f) => f.payloadSpanId ?? f.event.payload)).toEqual([
      "sail",
      "waves",
    ]);
    sub(slim, { type: "activity_subscribe", view: "index" });
    store.appendEvent("sail", "tool_output", "sea");
    stream.pump();
    expect(slim.frames.filter((f) => f.event?.payload === "sea")).toHaveLength(1);
    stream.handleUnsubscribe(slim.ws, { type: "activity_unsubscribe", view: "session", sessionId });
    sub(slim, { type: "activity_subscribe", view: "index", rootsOnly: true });
    const start = slim.frames.length;
    store.appendEvent("sail", "note", "hidden");
    store.endSpan("sail", { outcome: "success", endedAt: 1200 });
    store.endSpan("root-ithaca-turn", { outcome: "success", endedAt: 1300 });
    createTurnLifecycle(
      store,
      "voyage",
      sessionId,
      1400,
      () => {},
      () => 1500,
    ).finish("success");
    stream.pump();
    const frames = slim.frames.slice(start);
    expect(frames.filter((f) => f.span || f.event).map((f) => f.span?.spanId)).toEqual([
      "root-ithaca-turn",
    ]);
    expect(frames.at(-1).lifecycle.turnId).toBe("voyage");
  } finally {
    slim.close();
    full.close();
    db.close();
  }
});

test("the spans-only index catches up live steps without reading tool payloads or hiding owed events", () => {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db);
  const runId = "crossing";
  const root = rootInput(runId);
  const step = { ...root, spanId: "rigging", kind: "tool" as const, parentSpanId: root.spanId };
  store.startSpan(root);
  store.startSpan(step);
  store.appendEvent(step.spanId, "tool_input", "I".repeat(4096));
  const reads: Array<Parameters<typeof store.snapshotRun>> = [];
  const client = connection({
    ...store,
    snapshotRun(...args) {
      reads.push(args);
      return store.snapshotRun(...args);
    },
  });
  const index = { type: "activity_subscribe", view: "index", spansOnly: true } as const;
  const subscribe = (msg: Parameters<typeof client.stream.handleSubscribe>[1]) => {
    client.stream.handleSubscribe(client.ws, msg, "odysseus", false, everyRun("odysseus"));
    return client.frames.at(-1);
  };
  try {
    const snapshot = subscribe(index);
    expect(snapshot.spans.map((s: { spanId: string }) => s.spanId).sort()).toEqual([
      "rigging",
      root.spanId,
    ]);
    expect(snapshot.events).toEqual([]);
    expect(reads).toEqual([[runId, false, false]]);
    expect(store.snapshotRun(runId, false, false)?.events).toEqual([]);
    const start = client.frames.length;
    store.appendEvent(step.spanId, "tool_output", "O".repeat(8192));
    store.appendEvent(step.spanId, "note", "harbour");
    store.startSpan({ ...step, spanId: "rope" });
    client.stream.pump();
    expect(client.frames.slice(start).map((f) => f.span?.spanId)).toEqual(["rope"]);

    // Neither the list snapshot nor its shared floor may swallow a full
    // reader's pending payload. A full run always wins over a list.
    const detail = subscribe({ type: "activity_subscribe", view: "run", runId });
    expect(detail.events.map((e: { eventType: string }) => e.eventType)).toEqual([
      "tool_input",
      "tool_output",
      "note",
    ]);
    store.appendEvent("rope", "tool_input", "knot");
    const list = subscribe(index);
    expect(list.events).toEqual([]);
    expect(list.highWaterSeq[runId]).toBe(detail.highWaterSeq[runId]);
    client.stream.pump();
    expect(client.mirror.getState().events.rope?.map((e) => e.payload)).toEqual(["knot"]);
    client.stream.handleUnsubscribe(client.ws, {
      type: "activity_unsubscribe",
      view: "run",
      runId,
    });

    // A slim session still gets hints. The overlapping list cannot turn
    // that session's own snapshot or a later hint into a payload.
    const session = subscribe({
      type: "activity_subscribe",
      view: "session",
      sessionId: root.sessionId,
      includePayloads: false,
    });
    expect(session.events.map((e: { eventType: string }) => e.eventType)).toEqual(["note"]);
    store.appendEvent("rope", "tool_output", "holds");
    client.stream.pump();
    expect(client.frames.at(-1).payloadSpanId).toBe("rope");
    expect(client.frames.at(-1).event).toBeUndefined();
    const hidden = subscribe({ ...index, rootsOnly: true });
    expect(hidden.spans.map((s: { spanId: string }) => s.spanId)).toEqual([root.spanId]);
    subscribe({ type: "activity_subscribe", view: "index" });
    store.appendEvent("rope", "tool_output", "legacy");
    client.stream.pump();
    expect(client.frames.filter((f) => f.event?.payload === "legacy")).toHaveLength(1);
  } finally {
    client.close();
    db.close();
  }
});

test("a span list skips closed and hidden compute runs, including their children and floors", () => {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db);
  for (const runId of ["harbour", "compute:sails"]) {
    const root = rootInput(runId);
    store.startSpan(root);
    store.startSpan({ ...root, spanId: runId + "-child", parentSpanId: root.spanId, kind: "tool" });
  }
  const client = connection({
    ...store,
    snapshotRun(...args) {
      if (args[0] === "harbour") store.endSpan("root-harbour", { outcome: "success" });
      return store.snapshotRun(...args);
    },
  });
  const index = { type: "activity_subscribe", view: "index", spansOnly: true } as const;
  try {
    client.stream.handleSubscribe(client.ws, index, "odysseus", false, everyRun("odysseus"));
    expect(client.frames[0].spans).toEqual([]);
    expect(client.frames[0].highWaterSeq).toEqual({});
    client.stream.handleSubscribe(client.ws, index, "odysseus", true, everyRun("odysseus"));
    expect(
      client.frames
        .at(-1)
        .spans.map((s: { spanId: string }) => s.spanId)
        .sort(),
    ).toEqual(["compute:sails-child", "root-compute:sails"]);
  } finally {
    client.close();
    db.close();
  }
});

test("a rowless run names its floor to a root list but not to a span list, whose steps it would hide", () => {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db);
  store.startSpan(rootInput("harbour"));
  const client = connection({
    ...store,
    snapshotRun: (...args) => ({ ...store.snapshotRun(...args)!, spans: [] }),
  });
  const floors = (scope: { rootsOnly?: boolean; spansOnly?: boolean }) => {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index", ...scope },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    return client.frames.at(-1).highWaterSeq;
  };
  try {
    expect(floors({}), "LEGACY_LIST_KEEPS_THE_FLOOR").toEqual({ harbour: 1 });
    expect(floors({ rootsOnly: true }), "ROOT_LIST_KEEPS_THE_FLOOR").toEqual({ harbour: 1 });
    expect(floors({ spansOnly: true }), "SPAN_LIST_NAMES_NO_ROWLESS_RUN").toEqual({});
  } finally {
    client.close();
    db.close();
  }
});

test("the spans-only index carries later steps in append frames without any events", () => {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db);
  const root = rootInput("crossing");
  store.startSpan(root);
  for (let i = 1; i <= 100; i++) {
    const spanId = `sail-${i}`;
    store.startSpan({
      ...root,
      spanId,
      parentSpanId: root.spanId,
      kind: "tool",
      startedAt: root.startedAt + i,
    });
    store.appendEvent(spanId, "tool_input", "rigging");
  }
  const client = connection(store);
  try {
    client.stream.handleSubscribe(
      client.ws,
      { type: "activity_subscribe", view: "index", spansOnly: true },
      "odysseus",
      false,
      everyRun("odysseus"),
    );
    expect(client.frames.map((f) => f.spans.length)).toEqual([100, 1]);
    expect(client.frames[1].append).toBe(true);
    expect(client.frames.flatMap((f) => f.events)).toEqual([]);
    expect(Object.keys(client.mirror.getState().spans.crossing!)).toHaveLength(101);
    expect(client.mirror.getState().events).toEqual({});
  } finally {
    client.close();
    db.close();
  }
});

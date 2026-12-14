import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle.js";
import { createUiDb, openSharedUiDb } from "../src/db/client.js";
import { everyRun } from "./helpers/activity-viewer.js";

function withQueryObserver(
  db: Database,
  onAll: (sql: string, result: unknown[]) => void,
): { db: Database; sqls: string[] } {
  const sqls: string[] = [];
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") {
        return (sql: string) => {
          sqls.push(sql);
          const stmt = target.query(sql);
          return new Proxy(stmt, {
            get(stmtTarget, stmtProp) {
              const value = Reflect.get(stmtTarget, stmtProp, stmtTarget);
              if (stmtProp === "all" && typeof value === "function") {
                return (...args: unknown[]) => {
                  const rows = Reflect.apply(value, stmtTarget, args) as unknown[];
                  onAll(sql, rows);
                  return rows;
                };
              }
              return typeof value === "function" ? value.bind(stmtTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped, sqls };
}

describe("activity pump snapshot consistency (#4354) and keys-only pending floors (#4377)", () => {
  test("pump delivers both a span and a lifecycle committed on a second connection between its reads (#4354)", () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-pump-4354-"));
    const dbPath = join(dir, "ui.db");
    const readerDb = createUiDb(dbPath);
    const writerDb = openSharedUiDb(dbPath);
    try {
      const writerStore = createActivityStore(writerDb, { writer: "writer" });
      let injected = false;
      const observed = withQueryObserver(readerDb, (sql) => {
        if (injected || !sql.includes("JOIN activity_spans s ON s.span_id = c.span_id")) return;
        injected = true;
        // Commit a span and then a lifecycle on the second connection right after the span read.
        writerStore.startSpan({
          spanId: "span-raced",
          runId: "run-raced",
          sessionId: "ithaca",
          name: "invoke_agent",
          kind: "turn",
          origin: "session",
          startedAt: 2000,
        });
        createTurnLifecycle(
          writerStore,
          "turn-raced",
          "ithaca",
          2001,
          () => {},
          () => 2001,
        );
      });

      const readerStore = createActivityStore(observed.db, { writer: "reader" });
      const stream = createActivityStream(readerStore);
      const frames: Array<Record<string, unknown>> = [];
      const ws = {
        send(text: string) {
          frames.push(JSON.parse(text) as Record<string, unknown>);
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
        frames.length = 0;

        // Seed one span so the pump enters its change reads with cursor behind the log.
        writerStore.startSpan({
          spanId: "span-first",
          runId: "run-first",
          sessionId: "ithaca",
          name: "invoke_agent",
          kind: "turn",
          origin: "session",
          startedAt: 1000,
        });

        stream.pump();
        stream.pump();

        expect(injected, "RACE_INJECTED_BETWEEN_PUMP_READS").toBe(true);
        const deltas = frames.filter((f) => f.type === "activity_delta");
        const delivered = deltas.map((d) =>
          d.lifecycle
            ? `lifecycle:${(d.lifecycle as { turnId: string }).turnId}`
            : `span:${(d.span as { spanId: string }).spanId}`,
        );
        expect(delivered, "PUMP_DELIVERS_SPAN_AND_LIFECYCLE_IN_ORDER").toEqual([
          "span:span-first",
          "span:span-raced",
          "lifecycle:turn-raced",
        ]);
      } finally {
        stream.close();
      }
    } finally {
      writerDb.close();
      readerDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("changesSince does not skip a span when a span and event commit between its queries (#4354)", () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-changes-4354-"));
    const dbPath = join(dir, "ui.db");
    const readerDb = createUiDb(dbPath);
    const writerDb = openSharedUiDb(dbPath);
    try {
      const writerStore = createActivityStore(writerDb, { writer: "writer" });
      writerStore.startSpan({
        spanId: "span-root",
        runId: "run-events",
        sessionId: "ithaca",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        startedAt: 1000,
      });

      let injected = false;
      const observed = withQueryObserver(readerDb, (sql) => {
        if (injected || !sql.includes("JOIN activity_spans s ON s.span_id = c.span_id")) return;
        injected = true;
        writerStore.startSpan({
          spanId: "span-child-raced",
          runId: "run-events",
          parentSpanId: "span-root",
          sessionId: "ithaca",
          name: "tool.read",
          kind: "tool",
          origin: "session",
          startedAt: 1001,
        });
        writerStore.appendEvent("span-root", "note", { text: "raced event" }, 1002);
      });

      const readerStore = createActivityStore(observed.db, { writer: "reader" });
      const firstBatch = readerStore.changesSince(0, 200);
      expect(injected, "RACE_INJECTED_BETWEEN_SPAN_AND_EVENT_READS").toBe(true);
      const cursor = firstBatch.at(-1)?.changeId ?? 0;
      const secondBatch = readerStore.changesSince(cursor, 200);
      const all = [...firstBatch, ...secondBatch];
      const kinds = all.map((c) =>
        c.kind === "span" ? `span:${c.span.spanId}` : `event:${c.event.eventType}`,
      );
      expect(kinds, "CHANGES_SINCE_DELIVERS_SPAN_BEFORE_EVENT").toEqual([
        "span:span-root",
        "span:span-child-raced",
        "event:note",
      ]);
      for (let i = 1; i < all.length; i++) {
        expect(all[i]!.changeId).toBeGreaterThan(all[i - 1]!.changeId);
      }
    } finally {
      writerDb.close();
      readerDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("index snapshot with no open roots reads no activity_changes rows (#4377)", () => {
    const db = createUiDb(":memory:");
    try {
      const store = createActivityStore(db);
      const stream = createActivityStream(store);
      // Commit a completed run AFTER stream creation so pending changes exist while 0 roots are open.
      store.startSpan({
        spanId: "root-done",
        runId: "run-done",
        sessionId: "ithaca",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        startedAt: 1000,
      });
      store.appendEvent("root-done", "progress", "x".repeat(4096), 1001);
      store.endSpan("root-done", { outcome: "success", endedAt: 1002 });

      const observed = withQueryObserver(db, () => {});
      const observedStore = createActivityStore(observed.db);
      const observedStream = createActivityStream(observedStore);
      // Create more changes after observedStream starts so its cursor lags behind latestChangeCursor.
      store.startSpan({
        spanId: "root-done-2",
        runId: "run-done-2",
        sessionId: "ithaca",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        startedAt: 1003,
      });
      store.endSpan("root-done-2", { outcome: "success", endedAt: 1004 });

      observed.sqls.length = 0;
      const frames: unknown[] = [];
      try {
        observedStream.handleSubscribe(
          { send: (t: string) => frames.push(JSON.parse(t)) },
          { type: "activity_subscribe", view: "index" },
          "odysseus",
          false,
          everyRun("odysseus"),
        );
        const changeQueries = observed.sqls.filter((sql) => sql.includes("activity_changes"));
        expect(changeQueries, "NO_OPEN_ROOTS_READS_NO_CHANGE_ROWS").toEqual([]);
        expect(frames).toHaveLength(1);
      } finally {
        observedStream.close();
        stream.close();
      }
    } finally {
      db.close();
    }
  });

  test("index snapshot pending-floor calculation loads no span attributes or event payloads (#4377)", () => {
    const db = createUiDb(":memory:");
    try {
      const store = createActivityStore(db);
      store.startSpan({
        spanId: "root-open",
        runId: "run-open",
        sessionId: "ithaca",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        startedAt: 1000,
      });

      const observed = withQueryObserver(db, () => {});
      const observedStore = createActivityStore(observed.db);
      const stream = createActivityStream(observedStore);
      // Commit pending child spans and large events after the stream captured its cursor.
      store.startSpan({
        spanId: "child-1",
        runId: "run-open",
        parentSpanId: "root-open",
        sessionId: "ithaca",
        name: "tool.read",
        kind: "tool",
        origin: "session",
        attrs: { large: "a".repeat(8192) },
        startedAt: 1001,
      });
      for (let i = 0; i < 10; i++) {
        store.appendEvent("child-1", "chunk", "p".repeat(8192), 1002 + i);
      }

      observed.sqls.length = 0;
      const frames: Array<Record<string, unknown>> = [];
      try {
        stream.handleSubscribe(
          { send: (t: string) => frames.push(JSON.parse(t) as Record<string, unknown>) },
          { type: "activity_subscribe", view: "index" },
          "odysseus",
          false,
          everyRun("odysseus"),
        );
        const payloadJoins = observed.sqls.filter(
          (sql) =>
            sql.includes("activity_events") ||
            (sql.includes("activity_changes") && sql.includes("activity_spans")),
        );
        expect(payloadJoins, "PENDING_FLOOR_DOES_NOT_LOAD_SPAN_OR_EVENT_PAYLOADS").toEqual([]);
        const snapshot = frames[0] as { highWaterSeq: Record<string, number> };
        // Root was seq 1 (at cursor); child-1 was seq 2 (pending), so floor must be 1.
        expect(snapshot.highWaterSeq["run-open"], "PENDING_FLOOR_STILL_ACCURATE").toBe(1);
      } finally {
        stream.close();
      }
    } finally {
      db.close();
    }
  });

  test("writeLifecycle reads the existing lifecycle row once without joining activity_turn_clients", () => {
    const db = createUiDb(":memory:");
    try {
      const observed = withQueryObserver(db, () => {});
      const store = createActivityStore(observed.db);
      const life = createTurnLifecycle(
        store,
        "turn-update",
        "ithaca",
        1000,
        () => {},
        () => 1005,
      );
      observed.sqls.length = 0;
      life.mark("dequeuedAt");
      const clientJoins = observed.sqls.filter((sql) =>
        sql.includes("LEFT JOIN activity_turn_clients"),
      );
      const lifecycleReads = observed.sqls.filter(
        (sql) => sql.includes("SELECT") && sql.includes("FROM activity_turn_lifecycles"),
      );
      expect(clientJoins, "WRITE_LIFECYCLE_SKIPS_CLIENT_RECEIPT_JOIN").toEqual([]);
      expect(lifecycleReads, "WRITE_LIFECYCLE_READS_EXISTING_ROW_ONCE").toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

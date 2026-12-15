import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";

import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { createEffectiveSafety } from "../src/governance/effective-safety.js";
import { createSafetyCollector } from "../src/governance/safety-collector.js";
import { createCausalAdmissionSafety } from "../src/governance/causal-admission.js";
import {
  acknowledgeSafety,
  beginSafetyCollection,
  reserveSafetyWriteBatch,
  SafetyCapacityExhausted,
  safetyProjection,
} from "../src/governance/safety-store.js";
import { governanceEventRow } from "../src/governance/events.js";
import { occurrence } from "../src/governance/occurrence.js";
import { recordStatements } from "./helpers/statement-recorder.js";

function instrumentDb(db: Database) {
  const rec = recordStatements(db);
  let immediateTx = 0;
  let deferredTx = 0;
  const wrapped = new Proxy(rec.db, {
    get(target, prop) {
      if (prop === "transaction") {
        return <T extends (...args: never[]) => unknown>(fn: T) => {
          const tx = db.transaction(fn);
          const wrappedTx = ((...args: Parameters<T>) => Reflect.apply(tx, db, args)) as typeof tx;
          wrappedTx.immediate = ((...args: Parameters<T>) => {
            immediateTx++;
            return Reflect.apply(tx.immediate, tx, args);
          }) as typeof tx.immediate;
          wrappedTx.deferred = ((...args: Parameters<T>) => {
            deferredTx++;
            return Reflect.apply(tx.deferred, tx, args);
          }) as typeof tx.deferred;
          wrappedTx.exclusive = ((...args: Parameters<T>) =>
            Reflect.apply(tx.exclusive, tx, args)) as typeof tx.exclusive;
          return wrappedTx;
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return {
    db: wrapped,
    statements: rec.statements,
    counts: () => ({ immediateTx, deferredTx }),
    reset() {
      rec.statements.length = 0;
      immediateTx = 0;
      deferredTx = 0;
    },
  };
}

describe("safety collector batching and read-path deduplication (#6204)", () => {
  test("multi-signal begin() and result() commit in batched transactions with identical persisted rows", async () => {
    const raw = createUiDb(":memory:");
    try {
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const inst = instrumentDb(raw);
      const writes = createGovernanceWrites(inst.db);
      const turnId = "turn-batch-1";
      const bindingId = "bind-batch-1";
      await writes.safetyBegin({
        turnId,
        bindingId,
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1000,
      });
      await writes.safetyReady(turnId, "claude", 1);

      const abort = new AbortController();
      const collector = createSafetyCollector(inst.db, writes, {
        turnId,
        bindingId,
        backendId: "claude",
        sessionId: () => null,
        shellProxied: () => true,
        signal: abort.signal,
      });

      inst.reset();
      await collector.begin("call-multi", "WebFetch", {
        urls: ["https://ithaca.example/a", "https://ithaca.example/b", "https://ithaca.example/c"],
      });
      const beginTx = inst.counts().immediateTx;
      // 1 safetyReserveBatch + 1 safetyCommitBatch (which includes oblige in the same commit).
      expect(beginTx, "MULTI_SIGNAL_BEGIN_BATCHED_TX").toBeLessThanOrEqual(2);

      // Verify all 3 occurrences + 1 obligation are durable, 0 pending rows remain.
      const afterBegin = {
        occurrences: (
          raw
            .query(
              "SELECT COUNT(*) n FROM safety_records WHERE collection_id=? AND kind='occurrence'",
            )
            .get(bindingId) as { n: number }
        ).n,
        obligations: (
          raw
            .query("SELECT COUNT(*) n FROM safety_obligations WHERE collection_id=?")
            .get(bindingId) as { n: number }
        ).n,
        pending: (raw.query("SELECT COUNT(*) n FROM safety_pending").get() as { n: number }).n,
      };
      expect(afterBegin).toEqual({ occurrences: 3, obligations: 1, pending: 0 });

      inst.reset();
      await collector.result("call-multi", "WebFetch", "response text", true, [
        "segment-1",
        "segment-2",
      ]);
      const resultTx = inst.counts().immediateTx;
      // 3 extra segment occurrences + 6 taint_exposure transitions + 1 obligation discharge
      // must commit in 1 safetyReserveBatch + 1 safetyCommitBatch (<= 2 txns).
      expect(resultTx, "MULTI_SIGNAL_RESULT_BATCHED_TX").toBeLessThanOrEqual(2);

      const afterResult = {
        occurrences: (
          raw
            .query(
              "SELECT COUNT(*) n FROM safety_records WHERE collection_id=? AND kind='occurrence'",
            )
            .get(bindingId) as { n: number }
        ).n,
        exposures: (
          raw
            .query(
              "SELECT COUNT(*) n FROM safety_records WHERE collection_id=? AND kind='exposure' AND state='finalized'",
            )
            .get(bindingId) as { n: number }
        ).n,
        obligations: (
          raw
            .query("SELECT COUNT(*) n FROM safety_obligations WHERE collection_id=?")
            .get(bindingId) as { n: number }
        ).n,
        pending: (raw.query("SELECT COUNT(*) n FROM safety_pending").get() as { n: number }).n,
        events: (
          raw
            .query(
              "SELECT COUNT(*) n FROM governance_events WHERE turn_id=? AND kind IN ('taint','taint_exposure')",
            )
            .get(turnId) as { n: number }
        ).n,
      };
      expect(afterResult).toEqual({
        occurrences: 6,
        exposures: 6,
        obligations: 0,
        pending: 0,
        events: 12,
      });
    } finally {
      raw.close();
    }
  });

  test("readSafetyProjection short-circuits empty/clean scopes and avoids re-joining safety_collections", () => {
    const raw = createUiDb(":memory:");
    try {
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const inst = instrumentDb(raw);

      // Case 1: no collection exists -> zero queries against safety_records or safety_pending.
      inst.reset();
      const empty = safetyProjection(inst.db, "turn-absent", null);
      expect(empty.restriction).toBe("restricted");
      const emptyRecordOrPending = inst.statements.filter(
        (s) => s.sql.includes("safety_records") || s.sql.includes("safety_pending"),
      );
      expect(emptyRecordOrPending, "EMPTY_SCOPE_SKIPS_RECORDS_AND_PENDING").toEqual([]);

      // Case 2: clean collection exists -> no JOIN safety_collections on records/pending, single safety_meta read.
      beginSafetyCollection(raw, {
        turnId: "turn-clean",
        bindingId: "bind-clean",
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1000,
      });
      acknowledgeSafety(raw, "turn-clean", "claude", 1);

      inst.reset();
      const clean = safetyProjection(inst.db, "turn-clean", null);
      expect(clean.restriction).toBe("normal");
      const rejoined = inst.statements.filter(
        (s) =>
          (s.sql.includes("safety_records") || s.sql.includes("safety_pending")) &&
          s.sql.includes("JOIN safety_collections"),
      );
      const metaReads = inst.statements.filter((s) => s.sql.includes("FROM safety_meta"));
      const jsonValidScans = inst.statements.filter((s) => s.sql.includes("json_valid(r.payload)"));
      expect(rejoined, "CLEAN_PROJECTION_AVOIDS_COLLECTION_REJOINS").toEqual([]);
      expect(metaReads, "CLEAN_PROJECTION_READS_META_ONCE").toHaveLength(1);
      expect(jsonValidScans, "CLEAN_PROJECTION_SKIPS_JSON_VALID_SCAN").toEqual([]);
    } finally {
      raw.close();
    }
  });

  test("effectiveSafety and causalAdmission avoid redundant DB reads at unchanged safetyReadVersion and detect new taint immediately", async () => {
    const raw = createUiDb(":memory:");
    try {
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const inst = instrumentDb(raw);
      const writes = createGovernanceWrites(inst.db);
      const turnId = "turn-cache-1";
      const bindingId = "bind-cache-1";
      await writes.safetyBegin({
        turnId,
        bindingId,
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1000,
      });
      await writes.safetyReady(turnId, "claude", 1);

      const effective = createEffectiveSafety(inst.db, {
        turnId,
        sessionId: () => null,
        policyHash: null,
        writes,
        authority: () => ({ current: true, epoch: "0" }),
      });

      // Cold miss: safety_collections should not be scanned redundantly across projection + sequence + membership + recordingAvailable.
      inst.reset();
      const first = effective.read();
      expect(first.restricted).toBe(false);
      expect(first.recordingAvailable).toBe(true);
      const coldScopeScans = inst.statements.filter(
        (s) => s.sql.includes("FROM safety_collections") && s.sql.includes("dialogue_aliases"),
      );
      expect(coldScopeScans.length, "EFFECTIVE_COLD_MISS_SINGLE_SCOPE_SCAN").toBe(1);

      // Warm hit: zero deferred transactions (readSnapshot) and zero safety_collections scans.
      inst.reset();
      const second = effective.read();
      expect(second).toEqual(first);
      expect(inst.counts().deferredTx, "EFFECTIVE_WARM_HIT_SKIPS_READ_SNAPSHOT").toBe(0);
      expect(
        inst.statements.filter((s) => s.sql.includes("safety_collections")),
        "EFFECTIVE_WARM_HIT_SKIPS_COLLECTION_QUERIES",
      ).toEqual([]);

      // Causal admission: warm hit skips DB reads, and immediately invalidates on new taint.
      const ownIds: string[] = [];
      const causal = createCausalAdmissionSafety(inst.db, effective, {
        turnId,
        sessionId: () => null,
        writes,
        own: () => ({ ids: ownIds, valid: true }),
      });
      const c1 = causal.read();
      expect(c1.restricted).toBe(false);

      inst.reset();
      const c2 = causal.read();
      expect(c2).toEqual(c1);
      expect(inst.counts().deferredTx, "CAUSAL_WARM_HIT_SKIPS_READ_SNAPSHOT").toBe(0);
      expect(
        inst.statements.filter(
          (s) =>
            s.sql.includes("safety_collections") ||
            s.sql.includes("safety_records") ||
            s.sql.includes("safety_pending"),
        ),
        "CAUSAL_WARM_HIT_SKIPS_SAFETY_TABLE_QUERIES",
      ).toEqual([]);

      // Commit a taint occurrence -> causal and effective MUST immediately observe restricted = true!
      const abort = new AbortController();
      const collector = createSafetyCollector(inst.db, writes, {
        turnId,
        bindingId,
        backendId: "claude",
        sessionId: () => null,
        shellProxied: () => true,
        signal: abort.signal,
      });
      await collector.begin("call-taint", "WebFetch", { url: "https://ithaca.example/taint" });
      const c3 = causal.read();
      expect(c3.restricted, "CAUSAL_INVALIDATES_ON_NEW_TAINT").toBe(true);
      expect(effective.read().restricted, "EFFECTIVE_INVALIDATES_ON_NEW_TAINT").toBe(true);
    } finally {
      raw.close();
    }
  });

  test("reserveSafetyWriteBatch accounts cross-collection shared-session pending limits and recordBatch separates mixed turns", async () => {
    const raw = createUiDb(":memory:");
    try {
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      raw.exec("INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0)");
      beginSafetyCollection(raw, {
        turnId: "turn-s1",
        bindingId: "bind-s1",
        principalId: owner.id,
        sessionId: "ithaca",
        backendId: "claude",
        at: 1000,
      });
      beginSafetyCollection(raw, {
        turnId: "turn-s2",
        bindingId: "bind-s2",
        principalId: owner.id,
        sessionId: "ithaca",
        backendId: "claude",
        at: 1001,
      });

      const makeItem = (turnId: string, bindingId: string, i: number, bytes: number) => {
        const occ = occurrence(bindingId, "tool_web_input", `tu-${turnId}-${i}`, "open");
        const row = governanceEventRow({
          kind: "taint",
          turnId,
          sessionId: "ithaca",
          actor: "interactive",
          model: null,
          profile: "governed",
          dedupeKey: occ.id,
          payload: {
            source: "web_fetch",
            tool: "WebFetch",
            detail: "https://ithaca.example/a",
            occurrence: occ,
          },
        });
        return { row, id: `res-${turnId}-${i}`, bytes, occurrenceId: occ.id };
      };

      const halfLimit = 640 * 1024;
      expect(
        () =>
          reserveSafetyWriteBatch(raw, [
            makeItem("turn-s1", "bind-s1", 1, halfLimit),
            makeItem("turn-s2", "bind-s2", 1, halfLimit),
          ]),
        "RESERVE_BATCH_COUNTS_SHARED_SESSION_PENDING_ACROSS_COLLECTIONS",
      ).toThrow(SafetyCapacityExhausted);
      expect(
        (raw.query("SELECT COUNT(*) n FROM safety_pending").get() as { n: number }).n,
        "RESERVE_BATCH_ROLLS_BACK_ATOMICALLY",
      ).toBe(0);

      const writes = createGovernanceWrites(raw);
      // Seed turn-restricted directly with restricted_begin=1 so covered("turn-restricted") is true;
      // without per-turn chunk splitting, recordBatchChunk would swallow turn-failed's refusal!
      beginSafetyCollection(raw, {
        turnId: "turn-restricted",
        bindingId: "bind-restricted",
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1002,
        restricted: true,
      });
      expect(
        (
          raw
            .query("SELECT restricted_begin FROM safety_collections WHERE turn_id = ?")
            .get("turn-restricted") as { restricted_begin: number }
        ).restricted_begin,
        "TURN_RESTRICTED_IS_COVERED",
      ).toBe(1);
      await writes.safetyBegin({
        turnId: "turn-failed",
        bindingId: "bind-failed",
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1003,
      });
      await writes.safetyFail("turn-failed", new Error("forced failure"));
      const occ1 = occurrence("bind-restricted", "tool_web_input", "tu-mix-1", "open");
      const occ2 = occurrence("bind-failed", "tool_web_input", "tu-mix-2", "open");
      await expect(
        writes.recordBatch!(
          [
            {
              kind: "taint",
              turnId: "turn-restricted",
              sessionId: null,
              actor: "interactive",
              model: null,
              profile: "governed",
              dedupeKey: occ1.id,
              payload: {
                source: "web_fetch",
                tool: "WebFetch",
                detail: "https://ithaca.example/mix1",
                occurrence: occ1,
              },
            },
            {
              kind: "taint",
              turnId: "turn-failed",
              sessionId: null,
              actor: "interactive",
              model: null,
              profile: "governed",
              dedupeKey: occ2.id,
              payload: {
                source: "web_fetch",
                tool: "WebFetch",
                detail: "https://ithaca.example/mix2",
                occurrence: occ2,
              },
            },
          ],
          { beforeDelivery: true },
        ),
        "RECORD_BATCH_CHECKS_EACH_TURN_SCOPE",
      ).rejects.toThrow();
    } finally {
      raw.close();
    }
  });

  test("safety collector refuses truncated recordBatch replies in begin() and result() and reopens obligation", async () => {
    const raw = createUiDb(":memory:");
    try {
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      raw.exec("INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0)");
      const realWrites = createGovernanceWrites(raw);
      const origRecordBatch = realWrites.recordBatch!.bind(realWrites);
      let truncateNext = false;
      realWrites.recordBatch = async (inputs, opts) => {
        const res = await origRecordBatch(inputs, opts);
        if (truncateNext) {
          truncateNext = false;
          return { ...res, results: res.results.slice(0, Math.max(0, res.results.length - 1)) };
        }
        return res;
      };

      // 1. Truncated reply in begin() must fail instead of silently accepting missing acknowledgments.
      await realWrites.safetyBegin({
        turnId: "turn-trunc-1",
        bindingId: "bind-trunc-1",
        principalId: owner.id,
        sessionId: "ithaca",
        backendId: "claude",
        at: 1000,
      });
      await realWrites.safetyReady("turn-trunc-1", "claude", 1);
      const abort1 = new AbortController();
      const collector = createSafetyCollector(raw, realWrites, {
        turnId: "turn-trunc-1",
        bindingId: "bind-trunc-1",
        backendId: "claude",
        sessionId: () => "ithaca",
        shellProxied: () => true,
        signal: abort1.signal,
      });
      truncateNext = true;
      await expect(
        collector.begin("tu-trunc-begin", "WebFetch", { url: "https://ithaca.example/a" }),
        "BEGIN_BATCH_REFUSES_TRUNCATED_RESULTS",
      ).rejects.toThrow("Malformed recording acknowledgment");

      // 2. Fresh turn: begin succeeds, then result() receives truncated results -> must fail and reopen obligation.
      await realWrites.safetyBegin({
        turnId: "turn-trunc-2",
        bindingId: "bind-trunc-2",
        principalId: owner.id,
        sessionId: "ithaca",
        backendId: "claude",
        at: 1001,
      });
      await realWrites.safetyReady("turn-trunc-2", "claude", 1);
      const abort2 = new AbortController();
      const collector2 = createSafetyCollector(raw, realWrites, {
        turnId: "turn-trunc-2",
        bindingId: "bind-trunc-2",
        backendId: "claude",
        sessionId: () => "ithaca",
        shellProxied: () => true,
        signal: abort2.signal,
      });
      await collector2.begin("tu-trunc-res", "WebFetch", { url: "https://ithaca.example/b" });
      truncateNext = true;
      await expect(
        collector2.result("tu-trunc-res", "WebFetch", "Odysseus sailed past Scylla", true),
        "RESULT_BATCH_REFUSES_TRUNCATED_RESULTS",
      ).rejects.toThrow("Malformed recording acknowledgment");
      const openObligations = (
        raw
          .query("SELECT COUNT(*) AS n FROM safety_obligations WHERE tool_use_id = ?")
          .get("tu-trunc-res") as { n: number }
      ).n;
      expect(openObligations, "RESULT_BATCH_REOPENS_OBLIGATION_ON_TRUNCATED_RESULTS").toBe(1);

      // 3. Malformed/truncated safetyCommitBatch worker reply on a restricted turn must reject
      //    (never converted into tolerated { id: 0, recorded: false }) and on a normal turn must
      //    not falsely latch safety_meta.failed = 1.
      const truncDb = createUiDb(":memory:");
      try {
        const truncOwner = createPrincipal(truncDb, {
          authMethod: "password",
          label: "Odysseus",
          ttlSeconds: 3600,
        });
        beginSafetyCollection(truncDb, {
          turnId: "turn-trunc-restricted",
          bindingId: "bind-trunc-restricted",
          principalId: truncOwner.id,
          sessionId: null,
          backendId: "claude",
          at: 1000,
          restricted: true,
        });
        beginSafetyCollection(truncDb, {
          turnId: "turn-trunc-normal",
          bindingId: "bind-trunc-normal",
          principalId: truncOwner.id,
          sessionId: null,
          backendId: "claude",
          at: 1001,
        });
        const truncWriter = {
          offloop: false,
          channel(
            mod: {
              setup: (
                d: typeof truncDb,
                o: unknown,
              ) => Record<string, (...a: unknown[]) => unknown>;
            },
            opts: unknown,
          ) {
            const procs = mod.setup(truncDb, opts);
            return {
              ready: Promise.resolve(),
              async call(name: string, ...args: unknown[]) {
                const res = procs[name]!(...args);
                if (name === "safetyCommitBatch") {
                  return { ...(res as object), results: [] };
                }
                return res;
              },
              close: () => Promise.resolve(),
            };
          },
          idle: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
        const truncWrites = createGovernanceWrites(truncDb, truncWriter as never);
        const makeInput = (turnId: string, bindingId: string) => {
          const occ = occurrence(bindingId, "tool_web_input", `tu-${turnId}`, "open");
          return {
            kind: "taint" as const,
            turnId,
            sessionId: null,
            actor: "interactive" as const,
            model: null,
            profile: "governed" as const,
            dedupeKey: occ.id,
            payload: {
              source: "web_fetch" as const,
              tool: "WebFetch",
              detail: "https://ithaca.example/trunc",
              occurrence: occ,
            },
          };
        };
        await expect(
          truncWrites.recordBatch!([makeInput("turn-trunc-restricted", "bind-trunc-restricted")], {
            beforeDelivery: true,
          }),
          "RECORD_BATCH_RESTRICTED_REFUSES_MALFORMED_ACK",
        ).rejects.toThrow("Malformed recording acknowledgment");
        await expect(
          truncWrites.recordBatch!([makeInput("turn-trunc-normal", "bind-trunc-normal")], {
            beforeDelivery: true,
          }),
          "RECORD_BATCH_NORMAL_REFUSES_MALFORMED_ACK",
        ).rejects.toThrow("Malformed recording acknowledgment");
        const latched = (
          truncDb.query("SELECT failed FROM safety_meta WHERE singleton = 1").get() as {
            failed: number;
          }
        ).failed;
        expect(latched, "RECORD_BATCH_MALFORMED_ACK_DOES_NOT_LATCH_BRAIN").toBe(0);
      } finally {
        truncDb.close();
      }
    } finally {
      raw.close();
    }
  });
});

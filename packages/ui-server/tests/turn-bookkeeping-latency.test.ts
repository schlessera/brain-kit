import { describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { registerInboxWrites } from "../src/inbox/write-runtime.js";
import type { SqliteWriter } from "../src/db/write-worker.js";
import { createJournalAccounting } from "../src/brain/journal-accounting.js";
import { createJournalObjects } from "../src/brain/journal-objects.js";
import { journalStatement, setup as setupJournalStore } from "../src/brain/journal-store.js";
import { createTurnJournal, turnJournalState } from "../src/brain/turn-journal.js";
import { createTurnScope, SCOPE_FREE_BYTES } from "../src/brain/turn-scope.js";
import { createActivityStore } from "../src/activity/store.js";
import { createTurnRecorder } from "../src/activity/recorder.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createInteractiveShares } from "../src/inbox/interactive-share.js";
import { createInboxStore } from "../src/inbox/store.js";
import { createPolicyProposals } from "../src/brain/policy-proposal.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { recordGovernanceEvent } from "../src/governance/events.js";
import { contactedHosts } from "../src/governance/session-taint.js";
import { safetyQueue } from "../src/governance/safety-queue.js";
import { createPrincipal } from "../src/db/principals.js";
import { createEmission, createTurnTranscript } from "../src/ws/bridge-capabilities/emission.js";

function instrumentDb(raw: Database) {
  const statements: string[] = [];
  let immediateTx = 0;
  const db = new Proxy(raw, {
    get(target, prop) {
      if (prop === "query" || prop === "prepare") {
        return (sql: string) => {
          statements.push(sql);
          return (target[prop] as (s: string) => unknown)(sql);
        };
      }
      if (prop === "exec") {
        return (sql: string) => {
          statements.push(sql);
          return target.exec(sql);
        };
      }
      if (prop === "transaction") {
        return (fn: (...args: unknown[]) => unknown) => {
          const tx = target.transaction(fn);
          const wrapped = ((...args: unknown[]) => tx(...args)) as typeof tx;
          wrapped.immediate = ((...args: unknown[]) => {
            immediateTx++;
            return tx.immediate(...args);
          }) as typeof tx.immediate;
          wrapped.deferred = ((...args: unknown[]) => tx.deferred(...args)) as typeof tx.deferred;
          wrapped.exclusive = ((...args: unknown[]) =>
            tx.exclusive(...args)) as typeof tx.exclusive;
          return wrapped;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    db,
    statements,
    immediateTx: () => immediateTx,
    reset() {
      statements.length = 0;
      immediateTx = 0;
    },
  };
}

function planDetails(db: Database, sql: string, ...args: unknown[]): string[] {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as [])) as { detail: string }[]).map(
    (row) => row.detail,
  );
}

describe("turn bookkeeping, SQLite indexes, and commit batching (#6205)", () => {
  test("SQLite query plans executed by contactedHosts, insertGovernanceEvent, and turn-journal use dedicated indexes", async () => {
    const raw = createUiDb(":memory:");
    try {
      const inst = instrumentDb(raw);

      // Capture the actual SQL executed by contactedHosts().
      inst.reset();
      contactedHosts(inst.db, "ithaca");
      const contactedSql = inst.statements.find(
        (s) => s.includes("governance_events") && s.includes("egress_connection"),
      );
      expect(contactedSql, "CONTACTED_HOSTS_EXECUTED_QUERY").toBeDefined();
      const contacted = planDetails(raw, contactedSql!, "ithaca").join(" | ");
      expect(contacted, "CONTACTED_HOSTS_USES_SESSION_KIND_INDEX").toContain(
        "idx_governance_events_session_kind",
      );

      // Populate unbound events and capture the actual DELETE SQL executed by insertGovernanceEvent().
      inst.reset();
      recordGovernanceEvent(inst.db, {
        kind: "egress_connection",
        turnId: "turn-prune-1",
        sessionId: null,
        actor: "interactive",
        model: null,
        profile: "governed",
        payload: {
          host: "ithaca.example",
          port: 443,
          method: "GET",
          bytes: 128,
          accounting: "http_wire_bound",
          durationMs: 5,
          outcome: "completed",
        },
      });
      const pruneSql = inst.statements.find((s) => s.includes("DELETE FROM governance_events"));
      expect(pruneSql, "INSERT_GOVERNANCE_EVENT_EXECUTED_PRUNE").toBeDefined();
      const prune = planDetails(raw, pruneSql!, 1000).join(" | ");
      expect(prune, "UNBOUND_PRUNE_USES_PARTIAL_INDEX").toContain("idx_governance_events_unbound");

      // Capture the actual SQL queries executed by turn-journal startup/recovery & retention.
      const root = mkdtempSync(join(tmpdir(), "odysseus-plan6205-"));
      try {
        const brain = join(root, "brain");
        fs.mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
        writeFileSync(join(brain, "log.md"), "Day 1: Left Troy.\n");
        const dbPath = join(root, "ui.db");
        const jRaw = createUiDb(dbPath);
        const native = createNativeJournalFixture(brain, root);
        try {
          const jInst = instrumentDb(jRaw);
          const journal = createTurnJournal(jInst.db, {
            nativeManager: native.manager,
            brainPath: brain,
            dbPath,
            objectsRoot: join(root, "objects"),
          });
          await journal.ready;
          await journal.maintain();
          const openSql = jInst.statements.find(
            (s) => s.includes("FROM turn_journal_turns") && s.includes("ended_at IS NULL"),
          );
          expect(openSql, "JOURNAL_EXECUTED_OPEN_TURNS_QUERY").toBeDefined();
          const openTurns = planDetails(jRaw, openSql!).join(" | ");
          expect(openTurns, "JOURNAL_OPEN_TURNS_USES_PARTIAL_INDEX").toContain(
            "turn_journal_turns_open",
          );

          const endedSql = jInst.statements.find(
            (s) =>
              s.includes("FROM turn_journal_turns") &&
              s.includes("ended_at IS NOT NULL") &&
              s.includes("ended_at<?"),
          );
          expect(endedSql, "JOURNAL_EXECUTED_ENDED_TURNS_QUERY").toBeDefined();
          const endedTurns = planDetails(jRaw, endedSql!, 1000).join(" | ");
          expect(endedTurns, "JOURNAL_ENDED_TURNS_USES_PARTIAL_INDEX").toContain(
            "turn_journal_turns_ended",
          );
          await journal.close();
        } finally {
          await native.close();
          jRaw.close();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      raw.close();
    }
  });

  test("journal accounting avoids unused freelist_count and redundant SUM scans, and object store skips re-writing duplicate hashes", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-j6205-"));
    try {
      const dbPath = join(root, "ui.db");
      const raw = createUiDb(dbPath);
      try {
        const inst = instrumentDb(raw);
        const accounting = createJournalAccounting(inst.db, dbPath);

        // Fresh/checkpointed write (walBefore === 0): 0 freelist_count queries and 1 object SUM scan (down from 3).
        inst.reset();
        accounting.write(() => {});
        expect(
          inst.statements.filter((s) => s.includes("freelist_count")),
          "JOURNAL_MEASURE_SKIPS_FREELIST_COUNT",
        ).toEqual([]);
        expect(
          inst.statements.filter((s) =>
            s.includes("FROM turn_journal_objects WHERE state='present'"),
          ).length,
          "JOURNAL_ADMIT_FRESH_SINGLE_SUM_SCAN",
        ).toBe(1);

        // Subsequent write with WAL > 0: still skips pass-1 redundant SUM scan (2 instead of 3).
        inst.reset();
        accounting.write(() => {});
        expect(
          inst.statements.filter((s) => s.includes("freelist_count")),
          "JOURNAL_WARM_MEASURE_SKIPS_FREELIST_COUNT",
        ).toEqual([]);
        expect(
          inst.statements.filter((s) =>
            s.includes("FROM turn_journal_objects WHERE state='present'"),
          ).length,
          "JOURNAL_ADMIT_WARM_SKIPS_PASS1_SUM_SCAN",
        ).toBeLessThanOrEqual(2);

        // Duplicate putBytes and putFileAsync skip creating a temp file when hash+size already present.
        const objectsDir = join(root, "objects");
        const finishes: Array<{ hash: string; bytes: number; alreadyPresent: boolean }> = [];
        const objects = createJournalObjects(objectsDir, {
          reserve: (_bytes, _hash) => ({
            id: crypto.randomUUID(),
            finish(hash, bytes, alreadyPresent) {
              finishes.push({ hash, bytes, alreadyPresent });
            },
            cancel() {},
          }),
        });
        const payload = new TextEncoder().encode("Odysseus steers past Scylla.");
        const h1 = await objects.putBytes(payload);
        expect(finishes.at(-1)?.alreadyPresent).toBe(false);

        // Make objectsDir read-only (0o500): if putBytes/putFileAsync attempts to create a temp file,
        // the OS refuses with EACCES. A duplicate hit skips temp-file creation and succeeds cleanly.
        fs.chmodSync(objectsDir, 0o500);
        try {
          const h2 = await objects.putBytes(payload);
          expect(h2).toBe(h1);
          expect(
            finishes.at(-1)?.alreadyPresent,
            "PUT_BYTES_DUPLICATE_REPORTS_ALREADY_PRESENT",
          ).toBe(true);

          const srcFile = join(root, "note.md");
          writeFileSync(srcFile, payload);
          const fd = openSync(srcFile, fs.constants.O_RDONLY);
          try {
            const h3 = await objects.putFileAsync(fd, payload.length);
            expect(h3).toBe(h1);
            expect(
              finishes.at(-1)?.alreadyPresent,
              "PUT_FILE_DUPLICATE_REPORTS_ALREADY_PRESENT",
            ).toBe(true);
          } finally {
            closeSync(fd);
          }
        } finally {
          fs.chmodSync(objectsDir, 0o700);
          objects.close();
        }
      } finally {
        raw.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("journal store skips no-op collectObjects/recordObservation writes and turnJournal.state() avoids multi-table summary reads", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-js6205-"));
    try {
      const brain = join(root, "brain");
      fs.mkdirSync(brain, { recursive: true });
      const dbPath = join(root, "ui.db");
      const raw = createUiDb(dbPath);
      const inst = instrumentDb(raw);
      const store = setupJournalStore(inst.db, {
        dbPath,
        objectsRoot: join(root, "objects"),
      });

      // Empty collectObjects skips accounting.write completely.
      inst.reset();
      store.collectObjects();
      expect(inst.immediateTx(), "COLLECT_OBJECTS_NOOP_SKIPS_WRITE_TX").toBe(0);

      // Begin a turn, record one empty observation (stores empty config set), then second no-op observation skips accounting.write.
      store.statements([
        journalStatement(
          "INSERT INTO turn_journal_turns (turn_id,session_id,principal_id,actor,profile,kind,source_turn_id,model,policy_hash,started_at,state,pid,pid_start) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          "turn-noop",
          null,
          null,
          "interactive",
          "governed",
          "agent",
          null,
          null,
          null,
          1000,
          "recording",
          process.pid,
          "test",
        ),
      ]);
      store.recordObservation({
        turnId: "turn-noop",
        sequence: 0,
        changed: [],
        worktree: [],
        steeringPaths: [],
        steeringUnavailable: [],
        steeringInventoried: true,
        unreadable: [],
        overlaps: [],
        userPolicy: false,
        at: 1001,
      });
      inst.reset();
      store.recordObservation({
        turnId: "turn-noop",
        sequence: 0,
        changed: [],
        worktree: [],
        steeringPaths: [],
        steeringUnavailable: [],
        steeringInventoried: false,
        unreadable: [],
        overlaps: [],
        userPolicy: false,
        at: 1002,
      });
      expect(inst.immediateTx(), "NOOP_OBSERVATION_SKIPS_ACCOUNTING_WRITE").toBe(0);

      // turnJournalState() reads only turn_journal_turns (not turn_journal_changes / activity_run_rollups / turn_scope).
      const journal = createTurnJournal(inst.db, {
        brainPath: brain,
        dbPath,
        objectsRoot: join(root, "objects-2"),
      } as never);
      inst.reset();
      const st = turnJournalState(journal, "turn-noop");
      expect(st).toBe("recording");
      expect(
        inst.statements.filter(
          (s) =>
            s.includes("turn_journal_changes") ||
            s.includes("activity_run_rollups") ||
            s.includes("turn_scope"),
        ),
        "JOURNAL_STATE_SKIPS_HEAVY_SUMMARY_TABLES",
      ).toEqual([]);
      journal.close();
      raw.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("SessionCatalog batches session_info and result commits, TurnRecorder skips redundant patchSpan on resumed turns, and share/policy skip no-op binds", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-cat6205-"));
    try {
      const raw = createUiDb(":memory:");
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const inst = instrumentDb(raw);
      const govWrites = createGovernanceWrites(inst.db);
      const actStore = createActivityStore(inst.db);
      const catalog = createSessionCatalog(() => inst.db, undefined, undefined, {
        pricing: { price: () => null } as never,
        store: actStore,
        governance: govWrites,
      });
      await govWrites.safetyBegin({
        turnId: "turn-cat-1",
        bindingId: crypto.randomUUID(),
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1000,
      });

      // commitSessionInfo must exist and combine session upsert + governance bind + effectiveThinkingLevel into 1 tx.
      expect(typeof catalog.commitSessionInfo, "CATALOG_EXPOSES_COMMIT_SESSION_INFO").toBe(
        "function",
      );
      inst.reset();
      catalog.commitSessionInfo!({
        sessionId: "ithaca-session",
        promptText: "Return to Ithaca",
        providerId: "anthropic",
        backendId: "claude",
        turnId: "turn-cat-1",
        ownerPrincipalId: owner.id,
        creatorTurnId: "turn-cat-1",
        bindGovernance: true,
        effectiveThinkingLevel: "high",
      });
      await catalog.settled!();
      expect(inst.immediateTx(), "COMMIT_SESSION_INFO_SINGLE_IMMEDIATE_TX").toBe(1);
      expect(catalog.hasSession!("ithaca-session")).toBe(true);

      // commitTurnResult must combine session upsert + claudeUsage + stateRoom into 1 tx.
      expect(typeof catalog.commitTurnResult, "CATALOG_EXPOSES_COMMIT_TURN_RESULT").toBe(
        "function",
      );
      inst.reset();
      catalog.commitTurnResult!({
        sessionId: "ithaca-session",
        promptText: "Return to Ithaca",
        providerId: "anthropic",
        backendId: "claude",
        turnId: "turn-cat-1",
        costUsd: 0.01,
        numTurns: 1,
        stateRoom: {
          usedBytes: 1024,
          allowanceBytes: 1024 * 1024,
          observedAt: 2000,
        },
      });
      await catalog.settled!();
      expect(inst.immediateTx(), "COMMIT_TURN_RESULT_SINGLE_IMMEDIATE_TX").toBe(1);
      expect(catalog.readStateRoom!("ithaca-session")?.usedBytes).toBe(1024);

      // TurnRecorder on a resumed turn sets session.id on startSpan and skips redundant patchSpan on session_info.
      let patchCalls = 0;
      const wrappedActStore = {
        ...actStore,
        patchSpan(
          ...args: Parameters<typeof actStore.patchSpan>
        ): ReturnType<typeof actStore.patchSpan> {
          patchCalls++;
          return actStore.patchSpan(...args);
        },
      };
      const recorder = createTurnRecorder(
        { store: wrappedActStore },
        {
          turnId: "turn-resumed-1",
          sessionId: "ithaca-session",
          principalId: owner.id,
        },
      );
      recorder.observeFrame({
        type: "tool_use_start",
        toolUseId: "tu-1",
        toolName: "Read",
      });
      recorder.observeFrame({
        type: "session_info",
        sessionId: "ithaca-session",
        backendId: "claude",
        isNew: false,
      });
      expect(patchCalls, "RECORDER_RESUMED_SESSION_INFO_SKIPS_PATCH_SPAN").toBe(0);

      // Interactive shares and policy proposals skip write transactions on no-op binds for ordinary turns.
      const shares = createInteractiveShares(inst.db, root);
      inst.reset();
      await shares.bind("ordinary-turn", "ithaca-session");
      expect(inst.immediateTx(), "SHARE_NOOP_BIND_SKIPS_TX").toBe(0);

      const proposals = createPolicyProposals({
        root,
        db: inst.db,
        lock: { withLock: async (_k, fn) => fn() },
        observeUserPolicy() {},
        recordEvent() {},
      });
      inst.reset();
      await proposals.bind("ordinary-turn", "ithaca-session");
      expect(
        inst.statements.filter((s) => s.includes("UPDATE policy_proposals")),
        "POLICY_PROPOSAL_NOOP_BIND_SKIPS_UPDATE",
      ).toEqual([]);

      raw.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("commitSessionInfo tracks safety inflight guard, widens notifications on brain latch, and interactive-share tracks in-flight bind", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-guard6205-"));
    try {
      const raw = createUiDb(":memory:");
      const owner = createPrincipal(raw, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const gate = Promise.withResolvers<void>();
      let releaseFirst = false;
      const gatedWriter: SqliteWriter = {
        offloop: false,
        channel(mod, opts) {
          const procs = mod.setup(raw, opts);
          return {
            ready: Promise.resolve(),
            async call(name, ...args) {
              if (name === "commitSessionInfo" && !releaseFirst) {
                releaseFirst = true;
                await gate.promise;
              }
              return (procs[name as string] as (...a: unknown[]) => unknown)(...args) as never;
            },
            close: () => Promise.resolve(),
          };
        },
        idle: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      const govWrites = createGovernanceWrites(raw);
      const actStore = createActivityStore(raw);
      const catalog = createSessionCatalog(() => raw, undefined, undefined, {
        pricing: { price: () => null } as never,
        store: actStore,
        governance: govWrites,
        writer: gatedWriter,
      });
      await govWrites.safetyBegin({
        turnId: "turn-inflight-1",
        bindingId: crypto.randomUUID(),
        principalId: owner.id,
        sessionId: null,
        backendId: "claude",
        at: 1000,
      });

      const notified: Array<string | undefined | null> = [];
      const listener = (sid?: string | null) => {
        notified.push(sid);
      };
      safetyQueue(raw).listeners.add(listener);
      try {
        // Latch the brain before commitSessionInfo finishes; while in-flight,
        // owner recovery must see inflight > 0 and refuse.
        raw.exec("UPDATE safety_meta SET failed = 1 WHERE singleton = 1");
        catalog.commitSessionInfo!({
          sessionId: "ithaca-latched",
          promptText: "Return to Ithaca",
          providerId: "anthropic",
          backendId: "claude",
          turnId: "turn-inflight-1",
          ownerPrincipalId: owner.id,
          creatorTurnId: "turn-inflight-1",
          bindGovernance: true,
        });
        await expect(
          govWrites.recoverRecording("odysseus"),
          "COMMIT_SESSION_INFO_TRACKS_SAFETY_INFLIGHT",
        ).rejects.toThrow("Stop all safety producers before recovery");

        gate.resolve();
        await catalog.settled!();
        expect(notified, "COMMIT_SESSION_INFO_WIDENS_NOTIFY_ON_LATCH").toContain(undefined);
      } finally {
        safetyQueue(raw).listeners.delete(listener);
      }

      // Interactive shares: concurrent start/apply while bind() is in-flight must NOT bypass inboxWriter.
      const bindGate = Promise.withResolvers<void>();
      const shareCalls: string[] = [];
      const shareWriter: SqliteWriter = {
        offloop: false,
        channel(mod, opts) {
          const procs = mod.setup(raw, opts);
          return {
            ready: Promise.resolve(),
            async call(name, ...args) {
              shareCalls.push(String(name));
              if (name === "bind") await bindGate.promise;
              return (procs[name as string] as (...a: unknown[]) => unknown)(...args) as never;
            },
            close: () => Promise.resolve(),
          };
        },
        idle: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      // Create a valid inbox item and synthetic share row for run-share-1 (unbound session_id = NULL).
      const inboxStore = createInboxStore(raw);
      inboxStore.ingest({
        threadId: "thread-share-race-1",
        itemId: "item-1",
        dedupKey: "share-race-1",
        source: "share",
        stagingId: "stg-1",
        stakes: 1,
        expiresAt: Date.now() + 60_000,
      });
      raw
        .query(
          "INSERT INTO inbox_interactive_shares (item_id, staging_id, principal_id, session_id, run_id) VALUES (?, ?, ?, NULL, ?)",
        )
        .run("item-1", "stg-1", owner.id, "run-share-1");
      registerInboxWrites(raw, shareWriter);
      const shares = createInteractiveShares(raw, root);
      const binding = shares.bind("run-share-1", "session-bound-race");
      // While bind is still uncommitted on shareWriter, apply() for session-bound-race
      // must queue reserveApplication on shareWriter instead of bypassing to apply().
      const applying = shares
        .apply(
          owner.id,
          "run-other",
          "session-bound-race",
          () => true,
          { operation: "write", path: "notes/x.md", expectedBaseHash: null, content: "x" },
          async () => ({ ok: true, message: "ok", changes: [] }),
        )
        .catch(() => {});
      await Promise.resolve();
      expect(shareCalls, "CONCURRENT_APPLY_DOES_NOT_BYPASS_INFLIGHT_BIND").toContain(
        "reserveApplication",
      );
      bindGate.resolve();
      await Promise.all([binding, applying]);
      raw.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("TurnScope coalesces routine saves, recovers from throwing changed(), caches statfsSync within 500ms TTL, and finishes in a single UPDATE", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-scope6205-"));
    try {
      const raw = createUiDb(":memory:");
      raw.exec("INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0)");
      const inst = instrumentDb(raw);

      // 1. Routine save coalescing + recovery when options.changed throws.
      const saveGate = Promise.withResolvers<void>();
      let saveCalls = 0;
      let throwChangedOnce = true;
      const slowWriter: SqliteWriter = {
        offloop: false,
        channel(mod, opts) {
          const procs = mod.setup(inst.db, opts);
          return {
            ready: Promise.resolve(),
            async call(name, ...args) {
              if (name === "save") {
                saveCalls++;
                if (saveCalls === 1) await saveGate.promise;
              }
              return (procs[name as string] as (...a: unknown[]) => unknown)(...args) as never;
            },
            close: () => Promise.resolve(),
          };
        },
        idle: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
      let currentNow = 10_000;
      let totalBlocks = 1024 * 1024;
      let freeBytes = SCOPE_FREE_BYTES * 4;
      const statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() => ({
        blocks: totalBlocks,
        bsize: 4096,
        bavail: Math.floor(freeBytes / 4096),
      })) as unknown as typeof fs.statfsSync);
      try {
        const fakeJournal = {
          onObservation: () => () => {},
          inferenceInFlight: () => false,
        } as never;
        const scope = createTurnScope(inst.db, {
          brainPath: root,
          journal: fakeJournal,
          connected: () => true,
          changed: () => {
            if (throwChangedOnce) {
              throwChangedOnce = false;
              throw new Error("transient changed failure");
            }
          },
          now: () => currentNow,
          writer: slowWriter,
        });
        const policy = {
          scope: {
            max_files_changed: 50,
            max_minutes: 30,
            max_tool_calls: 50,
            max_bytes_written: 10 * 1024 * 1024,
          },
        } as never;
        await scope.begin("turn-scope-1", {
          sessionId: "ithaca",
          principalId: "odysseus",
          origin: "interactive",
          profile: "governed",
          policy,
          source: "default",
          hardTimeoutMs: 60_000,
          current: () => true,
          stop: () => {},
        });

        // Fire 5 tool calls rapidly within 100ms while save #1 is paused.
        statfsSpy.mockClear();
        saveCalls = 0;
        for (let i = 1; i <= 5; i++) {
          currentNow += 10;
          scope.toolCall("turn-scope-1", `call-${i}`);
        }
        // Only 1 statfsSync within the 500ms TTL when free >= 2 * SCOPE_FREE_BYTES!
        expect(statfsSpy.mock.calls.length, "TURN_SCOPE_STATFS_CACHED_WITHIN_TTL").toBe(1);
        // Only 1 save dispatched while in-flight; 4 coalesced into saveDirty.
        expect(saveCalls, "TURN_SCOPE_COALESCES_ROUTINE_SAVES_INFLIGHT").toBe(1);

        // Release save #1 (whose options.changed throws once!): saveInFlight must reset
        // and the single trailing dirty save must still flush all 5 tool calls!
        saveGate.resolve();
        await new Promise((r) => setTimeout(r, 20));
        expect(saveCalls, "TURN_SCOPE_FLUSHES_ONE_TRAILING_SAVE_AFTER_CHANGED_THROW").toBe(2);
        const persisted = JSON.parse(
          (
            raw.query("SELECT summary FROM turn_scope WHERE turn_id = ?").get("turn-scope-1") as {
              summary: string;
            }
          ).summary,
        ) as { calls: number };
        expect(persisted.calls, "TURN_SCOPE_PERSISTS_ALL_COALESCED_CALLS").toBe(5);

        // After 500ms TTL expires, statfsSync refreshes once.
        currentNow += 600;
        scope.toolCall("turn-scope-1", "call-6");
        expect(statfsSpy.mock.calls.length, "TURN_SCOPE_STATFS_REFRESHES_AFTER_TTL").toBe(2);

        // Below 2 * SCOPE_FREE_BYTES, TTL is bypassed so every check reads live free space.
        freeBytes = SCOPE_FREE_BYTES + 4096;
        currentNow += 600;
        scope.toolCall("turn-scope-1", "call-7");
        currentNow += 10;
        scope.toolCall("turn-scope-1", "call-8");
        expect(statfsSpy.mock.calls.length, "TURN_SCOPE_STATFS_BYPASSES_TTL_NEAR_FLOOR").toBe(4);

        // Large >80 GiB volume (200 GiB total -> 5% floor = 10 GiB, 2*floor = 20 GiB):
        // 15 GiB free is above 2 * SCOPE_FREE_BYTES (4 GiB) yet below 2 * 5% floor, so TTL MUST bypass!
        totalBlocks = Math.floor((200 * 1024 * 1024 * 1024) / 4096);
        freeBytes = 15 * 1024 * 1024 * 1024;
        currentNow += 600;
        scope.toolCall("turn-scope-1", "call-9");
        currentNow += 10;
        scope.toolCall("turn-scope-1", "call-10");
        expect(statfsSpy.mock.calls.length, "TURN_SCOPE_STATFS_BYPASSES_TTL_NEAR_5PCT_FLOOR").toBe(
          6,
        );

        // Backward clock jump (t < cachedSpace.at) must bypass TTL even with plenty of free space.
        freeBytes = 100 * 1024 * 1024 * 1024;
        currentNow += 600;
        scope.toolCall("turn-scope-1", "call-11");
        currentNow -= 1000;
        scope.toolCall("turn-scope-1", "call-12");
        expect(
          statfsSpy.mock.calls.length,
          "TURN_SCOPE_STATFS_BYPASSES_TTL_ON_CLOCK_ROLLBACK",
        ).toBe(8);

        // Single UPDATE on finish().
        inst.reset();
        const finished = await scope.finish("turn-scope-1");
        expect(finished).toBe(true);
        const scopeUpdates = inst.statements.filter((s) => s.includes("UPDATE turn_scope"));
        expect(scopeUpdates.length, "TURN_SCOPE_FINISH_SINGLE_UPDATE").toBe(1);
        scope.close();
      } finally {
        statfsSpy.mockRestore();
      }
      raw.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("createEmission defers effectiveThinkingLevel past pendingSessionNamed on new sessions and batches on resumed sessions", () => {
    const order: string[] = [];
    const batchInputs: Array<Record<string, unknown>> = [];
    const makeCtx = (onSessionNamed?: (sid: string) => void) => {
      const turn = {
        turnId: "turn-emit-1",
        sessionId: onSessionNamed ? undefined : "ithaca-session",
        principalId: "odysseus",
        abortController: new AbortController(),
        queue: [],
        retryRequest: { thinkingLevel: "max" },
      };
      const host = {
        coordinator: { bindSession() {} },
        catalog: {
          commitSessionInfo(input: Record<string, unknown>) {
            order.push("commitSessionInfo");
            batchInputs.push(input);
          },
          recordEffectiveThinkingLevel() {
            order.push("recordEffectiveThinkingLevel");
          },
        },
        dialogue: { draftSource: () => null },
        isPrincipalAuthorized: () => true,
        sendToTurnAudience() {},
      };
      return {
        host,
        turn,
        turnId: "turn-emit-1",
        requestId: "req-1",
        backendId: "claude",
        principalId: "odysseus",
        authorization: { valid: true },
        signal: turn.abortController.signal,
        sessionBinding: { failed: false },
      } as never;
    };

    // New session: pendingSessionNamed inserts message_sources before recordEffectiveThinkingLevel.
    const newCtx = makeCtx((sid) => order.push(`named:${sid}`));
    const newEmission = createEmission(newCtx, createTurnTranscript(newCtx), {
      promptText: "Return to Ithaca",
      onSessionNamed: (sid) => order.push(`named:${sid}`),
    });
    newEmission.emit({
      type: "session_info",
      sessionId: "new-ithaca",
      backendId: "claude",
      isNew: true,
      effectiveThinkingLevel: "high",
    });
    expect(
      batchInputs[0]?.effectiveThinkingLevel,
      "NEW_SESSION_DEFERS_THINKING_FROM_BATCH",
    ).toBeUndefined();
    expect(order, "NEW_SESSION_RECORDS_THINKING_AFTER_NAMED").toEqual([
      "commitSessionInfo",
      "named:new-ithaca",
      "recordEffectiveThinkingLevel",
    ]);

    // Resumed session: message_sources already exists so commitSessionInfo batches it once.
    order.length = 0;
    batchInputs.length = 0;
    const resumedCtx = makeCtx();
    const resumedEmission = createEmission(resumedCtx, createTurnTranscript(resumedCtx), {
      promptText: "Continue voyage",
    });
    resumedEmission.emit({
      type: "session_info",
      sessionId: "ithaca-session",
      backendId: "claude",
      isNew: false,
      effectiveThinkingLevel: "low",
    });
    expect(batchInputs[0]?.effectiveThinkingLevel, "RESUMED_SESSION_BATCHES_THINKING").toBe("low");
    expect(order, "RESUMED_SESSION_SKIPS_DUPLICATE_THINKING_WRITE").toEqual(["commitSessionInfo"]);
  });

  test("journal accounting does not latch scrubSchemaPresent on rolled-back ensureScrubQuarantine, share/policy bind reject instead of throwing synchronously, and commitTurnResult isolates claudeUsage failures", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-r2-6205-"));
    try {
      // 1. Rolled-back ensureScrubQuarantine must NOT latch scrubSchemaPresent=true.
      const jPath = join(root, "journal.db");
      const jDb = createUiDb(jPath);
      jDb.exec("DROP TABLE IF EXISTS journal.turn_journal_scrub_quarantine");
      let createdInTx = false;
      const rollbackDb = new Proxy(jDb, {
        get(target, prop) {
          if (prop === "exec") {
            return (sql: string) => {
              const res = target.exec(sql);
              if (sql.includes("turn_journal_scrub_quarantine")) createdInTx = true;
              return res;
            };
          }
          if (prop === "query") {
            return (sql: string) => {
              const stmt = target.query(sql);
              if (
                createdInTx &&
                target.inTransaction &&
                sql.includes("PRAGMA journal.page_count")
              ) {
                return {
                  get: () => ({ page_count: 99_999 }),
                };
              }
              return stmt;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const accounting = createJournalAccounting(rollbackDb, jPath);
      // ensureScrubQuarantine creates the table, runs measure() inside the tx, then rolls back on page allowance.
      expect(accounting.ensureScrubQuarantine(), "SCRUB_SCHEMA_ROLLED_BACK_ON_ALLOWANCE").toBe(
        false,
      );
      createdInTx = false;
      // Subsequent accounting.write() must NOT crash with "no such table: turn_journal_scrub_quarantine".
      expect(
        () => accounting.write(() => {}),
        "SCRUB_SCHEMA_CACHE_NOT_LATCHED_ON_ROLLBACK",
      ).not.toThrow();
      jDb.close();

      // 2. interactive-share start/bind/end and policy-proposal bind return rejected Promises on DB error.
      const brokenDb = createUiDb(":memory:");
      brokenDb.close();
      const shares = createInteractiveShares(brokenDb, root);
      const proposals = createPolicyProposals({
        root,
        db: brokenDb,
        lock: { withLock: async (_k, fn) => fn() },
        observeUserPolicy() {},
        recordEvent() {},
      });
      let startSyncThrew = false;
      let startPromise: Promise<unknown> | undefined;
      try {
        startPromise = shares.start("odysseus", "run-1", "sess-1", undefined, () => true);
      } catch {
        startSyncThrew = true;
      }
      expect(startSyncThrew, "INTERACTIVE_SHARE_START_NO_SYNC_THROW").toBe(false);
      await expect(startPromise!).rejects.toThrow();

      let syncThrew = false;
      let bindPromise: Promise<unknown> | undefined;
      try {
        bindPromise = shares.bind("run-1", "sess-1");
      } catch {
        syncThrew = true;
      }
      expect(syncThrew, "INTERACTIVE_SHARE_BIND_NO_SYNC_THROW").toBe(false);
      await expect(bindPromise!).rejects.toThrow();

      let endSyncThrew = false;
      let endPromise: Promise<unknown> | undefined;
      try {
        endPromise = shares.end("run-1");
      } catch {
        endSyncThrew = true;
      }
      expect(endSyncThrew, "INTERACTIVE_SHARE_END_NO_SYNC_THROW").toBe(false);
      await expect(endPromise!).rejects.toThrow();

      let propSyncThrew = false;
      let propPromise: Promise<unknown> | undefined;
      try {
        propPromise = proposals.bind("turn-1", "sess-1");
      } catch {
        propSyncThrew = true;
      }
      expect(propSyncThrew, "POLICY_PROPOSAL_BIND_NO_SYNC_THROW").toBe(false);
      await expect(propPromise!).rejects.toThrow();

      // 3. commitTurnResult isolates claudeUsage trigger failures inside SAVEPOINT claude_usage
      //    and keeps Claude usage accounting open even when the chat retired mid-turn (#3228).
      const catDb = createUiDb(":memory:");
      catDb.exec(
        "CREATE TRIGGER fail_claude_usage BEFORE INSERT ON claude_usage_turns WHEN NEW.session_id = 'ithaca-isolated' BEGIN SELECT RAISE(ABORT, 'forced usage failure'); END",
      );
      const loggedErrors: string[] = [];
      const catalog = createSessionCatalog(() => catDb, {
        emit(rec: { body?: string; attributes?: Record<string, unknown> }) {
          if (rec.body) {
            loggedErrors.push(`${rec.body}: ${String(rec.attributes?.error ?? "")}`);
          }
        },
      } as never);
      catalog.commitTurnResult!({
        sessionId: "ithaca-isolated",
        promptText: "Return to Ithaca",
        costUsd: 0.01,
        numTurns: 1,
        providerId: "anthropic",
        backendId: "claude",
        turnId: "turn-iso-1",
        claudeUsage: {
          evidence: {
            completed: {
              perModel: {
                "claude-sonnet": {
                  inputTokens: 10,
                  outputTokens: 5,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                },
              },
            },
          } as never,
          resumed: false,
        },
        stateRoom: {
          usedBytes: 1024,
          allowanceBytes: 1_048_576,
          observedAt: 2000,
        },
      });
      await catalog.settled!();
      const row = catDb.query("SELECT id FROM sessions WHERE id = ?").get("ithaca-isolated");
      const sr = catDb
        .query("SELECT session_id FROM session_state_room WHERE session_id = ?")
        .get("ithaca-isolated");
      expect(
        loggedErrors.some((msg) => msg.includes("forced usage failure")),
        "COMMIT_TURN_RESULT_REPORTS_SAVEPOINT_TRIGGER_FAILURE",
      ).toBe(true);
      expect(row, "COMMIT_TURN_RESULT_SAVES_SESSION_ON_USAGE_FAILURE").toBeTruthy();
      expect(sr, "COMMIT_TURN_RESULT_SAVES_STATE_ROOM_ON_USAGE_FAILURE").toBeTruthy();

      // 4. Retired chat mid-turn: commitTurnResult refuses session/state-room writes yet still commits Claude usage accounting.
      catDb
        .query(
          "INSERT INTO chat_lifecycles (id, kind, principal_id, backend_id, generation, operation_id, retired_at) VALUES (?, 'session', ?, ?, 2, ?, ?)",
        )
        .run("lc-retired-1", "odysseus", "claude", "op-retired-1", 1000);
      catDb
        .query(
          "INSERT INTO chat_retired_identities (kind, id, lifecycle_id) VALUES ('session', ?, ?)",
        )
        .run("ithaca-retired", "lc-retired-1");
      catalog.commitTurnResult!({
        sessionId: "ithaca-retired",
        promptText: "Retiring voyage",
        costUsd: 0.02,
        numTurns: 1,
        providerId: "anthropic",
        backendId: "claude",
        turnId: "turn-ret-1",
        claudeUsage: {
          evidence: {
            completed: {
              perModel: {
                "claude-sonnet": {
                  inputTokens: 120,
                  outputTokens: 40,
                  cacheReadTokens: 0,
                  cacheCreationTokens: 0,
                },
              },
            },
          } as never,
          resumed: false,
        },
        stateRoom: {
          usedBytes: 2048,
          allowanceBytes: 1_048_576,
          observedAt: 2001,
        },
      });
      await catalog.settled!();
      expect(
        catDb.query("SELECT id FROM sessions WHERE id = ?").get("ithaca-retired"),
        "COMMIT_TURN_RESULT_REFUSES_SESSION_ON_RETIRED_CHAT",
      ).toBeNull();
      expect(
        catDb
          .query("SELECT session_id FROM session_state_room WHERE session_id = ?")
          .get("ithaca-retired"),
        "COMMIT_TURN_RESULT_REFUSES_STATE_ROOM_ON_RETIRED_CHAT",
      ).toBeNull();
      expect(
        catDb.query("SELECT turn_id FROM claude_usage_turns WHERE turn_id = ?").get("turn-ret-1"),
        "COMMIT_TURN_RESULT_KEEPS_ACCOUNTING_OPEN_ON_RETIRED_CHAT",
      ).toBeTruthy();
      catDb.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

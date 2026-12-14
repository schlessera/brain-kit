import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, openSync, closeSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createJournalAccounting } from "../src/brain/journal-accounting.js";
import { createJournalObjects } from "../src/brain/journal-objects.js";
import {
  journalStatement,
  setup as setupJournalStore,
} from "../src/brain/journal-store.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createTurnScope } from "../src/brain/turn-scope.js";
import { createActivityStore } from "../src/activity/store.js";
import { createTurnRecorder } from "../src/activity/recorder.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createInteractiveShares } from "../src/inbox/interactive-share.js";
import { createPolicyProposals } from "../src/brain/policy-proposal.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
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
          wrapped.exclusive = ((...args: unknown[]) => tx.exclusive(...args)) as typeof tx.exclusive;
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
  return (
    db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as [])) as { detail: string }[]
  ).map((row) => row.detail);
}

describe("turn bookkeeping, SQLite indexes, and commit batching (#6205)", () => {
  test("SQLite query plans use dedicated indexes for contactedHosts, unbound prune, and turn_journal_turns open/ended scans", () => {
    const db = createUiDb(":memory:");
    try {
      const contacted = planDetails(
        db,
        "SELECT payload FROM governance_events WHERE session_id = ? AND kind = 'egress_connection' ORDER BY id ASC",
        "ithaca",
      ).join(" | ");
      expect(contacted, "CONTACTED_HOSTS_USES_SESSION_KIND_INDEX").toContain(
        "idx_governance_events_session_kind",
      );

      const prune = planDetails(
        db,
        "DELETE FROM governance_events INDEXED BY idx_governance_events_unbound WHERE session_id IS NULL AND kind NOT IN ('taint', 'taint_exposure') AND at < ? AND id IS NOT (SELECT MAX(id) FROM governance_events WHERE kind = 'google_availability')",
        1000,
      ).join(" | ");
      expect(prune, "UNBOUND_PRUNE_USES_PARTIAL_INDEX").toContain("idx_governance_events_unbound");

      const openTurns = planDetails(
        db,
        "SELECT turn_id FROM turn_journal_turns WHERE ended_at IS NULL ORDER BY started_at ASC",
      ).join(" | ");
      expect(openTurns, "JOURNAL_OPEN_TURNS_USES_PARTIAL_INDEX").toContain(
        "turn_journal_turns_open",
      );

      const endedTurns = planDetails(
        db,
        "SELECT turn_id FROM turn_journal_turns WHERE ended_at IS NOT NULL AND ended_at < ? ORDER BY ended_at ASC",
        1000,
      ).join(" | ");
      expect(endedTurns, "JOURNAL_ENDED_TURNS_USES_PARTIAL_INDEX").toContain(
        "turn_journal_turns_ended",
      );
    } finally {
      db.close();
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
          expect(finishes.at(-1)?.alreadyPresent, "PUT_BYTES_DUPLICATE_REPORTS_ALREADY_PRESENT").toBe(
            true,
          );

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
        at: 1002,
      });
      expect(inst.immediateTx(), "NOOP_OBSERVATION_SKIPS_ACCOUNTING_WRITE").toBe(0);

      // TurnJournal.state() reads only turn_journal_turns (not turn_journal_changes / activity_run_rollups / turn_scope).
      const journal = createTurnJournal(inst.db, {
        brainPath: brain,
        dbPath,
        objectsRoot: join(root, "objects-2"),
      });
      expect(typeof (journal as { state?: unknown }).state, "JOURNAL_EXPOSES_STATE_METHOD").toBe(
        "function",
      );
      inst.reset();
      const st = (journal as { state: (id: string) => string }).state("turn-noop");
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
      expect(
        typeof catalog.commitSessionInfo,
        "CATALOG_EXPOSES_COMMIT_SESSION_INFO",
      ).toBe("function");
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
      expect(
        typeof catalog.commitTurnResult,
        "CATALOG_EXPOSES_COMMIT_TURN_RESULT",
      ).toBe("function");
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
          scope: "session",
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
          runId: "turn-resumed-1",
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

  test("TurnScope coalesces routine saves and finishes in a single UPDATE", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-scope6205-"));
    try {
      const raw = createUiDb(":memory:");
      raw.exec("INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0)");
      const inst = instrumentDb(raw);
      const fakeJournal = {
        onObservation: () => () => {},
        inferenceInFlight: () => false,
      } as never;
      const scope = createTurnScope(inst.db, {
        brainPath: root,
        journal: fakeJournal,
        connected: () => true,
        changed: () => {},
        space: () => ({ total: 100 * 1024 ** 3, free: 50 * 1024 ** 3 }),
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

      inst.reset();
      const finished = await scope.finish("turn-scope-1");
      expect(finished).toBe(true);
      const scopeUpdates = inst.statements.filter((s) =>
        s.includes("UPDATE turn_scope"),
      );
      expect(scopeUpdates.length, "TURN_SCOPE_FINISH_SINGLE_UPDATE").toBe(1);
      scope.close();
      raw.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("createEmission records effectiveThinkingLevel once (not twice) on resumed session_info", () => {
    let thinkingCalls = 0;
    const turn = {
      turnId: "turn-emit-1",
      sessionId: "ithaca-session",
      principalId: "odysseus",
      abortController: new AbortController(),
      queue: [],
      retryRequest: { thinkingLevel: "high" },
    };
    const host = {
      coordinator: { bindSession() {} },
      catalog: {
        persistSessionStub() {},
        bindGovernanceEvents() {},
        recordEffectiveThinkingLevel() {
          thinkingCalls++;
        },
      },
      dialogue: { draftSource: () => null },
      isPrincipalAuthorized: () => true,
      sendToTurnAudience() {},
    };
    const ctx = {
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
    const emission = createEmission(ctx, createTurnTranscript(ctx), {
      promptText: "Return to Ithaca",
    });
    emission.emit({
      type: "session_info",
      sessionId: "ithaca-session",
      backendId: "claude",
      effectiveThinkingLevel: "high",
    });
    expect(thinkingCalls, "EMISSION_RECORDS_EFFECTIVE_THINKING_LEVEL_ONCE").toBe(1);
  });
});

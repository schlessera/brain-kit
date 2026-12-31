/**
 * Per-turn and per-tick lookups on tables that grow for the life of a host
 * search an index instead of scanning the table (#5071, epic #4665). Where a
 * call site can run on a fresh database, its own statements are recorded and
 * planned with the arguments it bound; the rest are planned as their source
 * text, which the comment above each names.
 */
import { expect, test } from "bun:test";
import type { Database, Statement } from "bun:sqlite";
import { draftReferencedBytes, insertAttachment, poolCharged } from "../src/attachments/store.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createDraftStore } from "../src/drafts/store.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { createSafetyCollector } from "../src/governance/safety-collector.js";
import { safetyEvidenceSequence, safetyProjection } from "../src/governance/safety-store.js";
import { createActivityNotifier } from "../src/activity/notify.js";
import { createActivityStore } from "../src/activity/store.js";
import { reconcileInboxBudgets } from "../src/inbox/budget.js";
import { saveConversationEpoch } from "../src/ws/conversation-storage.js";

const plan = (db: Database, sql: string, params: unknown[]) => {
  const explain = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  try {
    return (explain.all(...(params as never[])) as Array<{ detail: string }>).map(
      (row) => row.detail,
    );
  } finally {
    explain.finalize();
  }
};

/** Every statement `run` executes through `db.query`, with the arguments it bound. */
function recorded(db: Database, run: () => void): Array<{ sql: string; params: unknown[] }> {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  const query = db.query;
  const wrapped = new Map<Statement, Record<string, unknown>>();
  db.query = ((sql: string) => {
    const statement = query.call(db, sql) as Statement;
    if (!wrapped.has(statement)) {
      const originals: Record<string, unknown> = {};
      for (const method of ["get", "all", "run", "values", "iterate"] as const) {
        const original = (statement as any)[method];
        originals[method] = original;
        (statement as any)[method] = (...params: unknown[]) => {
          seen.push({ sql, params });
          return original.apply(statement, params);
        };
      }
      wrapped.set(statement, originals);
    }
    return statement;
  }) as typeof db.query;
  try {
    run();
  } finally {
    db.query = query;
    for (const [statement, originals] of wrapped) Object.assign(statement, originals);
  }
  return seen;
}

/** Plan steps that read every row of one of `tables` (or an alias of it), with no index. */
const fullScans = (steps: string[], names: string[]) =>
  steps.filter(
    (step) =>
      names.some((name) => new RegExp(`^SCAN ${name}( |$)`).test(step)) &&
      !/ USING (COVERING )?INDEX /.test(step),
  );

test("the safety projection and evidence sequence a turn, a write and every subscribed socket read scan no ledger table (#5071)", async () => {
  const db = createUiDb(":memory:");
  try {
    const emptyStatements = recorded(db, () => {
      safetyProjection(db, null, "odysseus-voyage");
      safetyEvidenceSequence(db, null, "odysseus-voyage");
    });
    const owner = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    });
    const writes = createGovernanceWrites(db);
    await writes.safetyBegin({
      turnId: "turn-plan-1",
      bindingId: "bind-plan-1",
      principalId: owner.id,
      sessionId: null,
      backendId: "claude",
      at: 1000,
    });
    await writes.safetyReady("turn-plan-1", "claude", 1);
    const collector = createSafetyCollector(db, writes, {
      turnId: "turn-plan-1",
      bindingId: "bind-plan-1",
      backendId: "claude",
      sessionId: () => null,
      shellProxied: () => true,
      signal: new AbortController().signal,
    });
    await collector.begin("call-plan-1", "WebFetch", { url: "https://ithaca.example/log" });
    let populatedProjection: ReturnType<typeof safetyProjection> | undefined;
    const populatedStatements = recorded(db, () => {
      populatedProjection = safetyProjection(db, "turn-plan-1", null);
      safetyEvidenceSequence(db, "turn-plan-1", null);
    });
    expect(
      populatedProjection?.unresolvedCount,
      "populated setup has unresolved taint",
    ).toBeGreaterThan(0);
    const statements = [...emptyStatements, ...populatedStatements];
    const ledger = statements.filter(({ sql }) =>
      /\bFROM safety_(collections|records|bindings|decisions|pending)\b/.test(sql),
    );
    expect(ledger.length, "both read the ledger").toBeGreaterThanOrEqual(4);
    expect(
      populatedStatements.some(({ sql }) => /\bFROM safety_records\b/.test(sql)),
      "populated path reads safety_records",
    ).toBe(true);
    expect(
      populatedStatements.some(({ sql }) => /\bFROM safety_bindings\b/.test(sql)),
      "populated path reads safety_bindings",
    ).toBe(true);
    const scans = ledger.flatMap(({ sql, params }) =>
      fullScans(plan(db, sql, params), [
        "c",
        "r",
        "d",
        "b",
        "p",
        "x",
        "safety_collections",
        "safety_records",
        "safety_bindings",
        "safety_decisions",
        "safety_pending",
      ]).map((step) => ({ sql: sql.replace(/\s+/g, " ").slice(0, 80), step })),
    );
    expect(scans, "SAFETY_PROJECTION_SCANS_NO_LEDGER_TABLE").toEqual([]);
  } finally {
    db.close();
  }
});

test("the owner lookups and the taint join search an index (#5071)", () => {
  const db = createUiDb(":memory:");
  // Migration 113's covering `google_safety_collections_owner` (history_owner_id, generation, id)
  // extends 105's owner index, so the planner may search either.
  const OWNER_INDEXES = ["safety_collections_history_owner", "google_safety_collections_owner"];
  const LOOKUPS: Array<{ name: string; sql: string; params: unknown[]; indexes: string[] }> = [
    // beginSafetyCollection, governance/safety-store.ts
    {
      name: "owner collected",
      sql: "SELECT 1 FROM safety_collections WHERE history_owner_id=? AND generation=? LIMIT 1",
      params: ["ithaca", "1"],
      indexes: OWNER_INDEXES,
    },
    {
      name: "owner epochs",
      sql: "SELECT COUNT(*) n FROM safety_collections WHERE history_owner_id=? AND generation=?",
      params: ["ithaca", "1"],
      indexes: OWNER_INDEXES,
    },
    // sessionTaint, governance/session-taint.ts
    {
      name: "taint event",
      sql: `SELECT g.id,r.source FROM safety_records r
    LEFT JOIN safety_legacy_events m ON m.record_id=r.id LEFT JOIN governance_events g ON g.id=m.event_id WHERE r.id=?`,
      params: ["loom"],
      indexes: ["safety_legacy_events_record"],
    },
  ];
  try {
    const planned = LOOKUPS.map(({ name, sql, params, indexes }) => {
      const steps = plan(db, sql, params);
      return {
        name,
        scans: fullScans(steps, ["safety_collections", "m"]),
        indexed: steps.some((step) => indexes.some((index) => step.includes(` INDEX ${index} `))),
      };
    });
    expect(planned, "OWNER_AND_TAINT_LOOKUPS_SEARCH_AN_INDEX").toEqual(
      LOOKUPS.map(({ name }) => ({ name, scans: [], indexed: true })),
    );
  } finally {
    db.close();
  }
});

test("the inbox drain's budget reconcile and the admission totals read only the rows they need (#5071)", () => {
  const db = createUiDb(":memory:");
  try {
    const statements = recorded(db, () => {
      reconcileInboxBudgets(db, Date.parse("2026-07-12T09:00:00Z"));
    });
    const reconcile = statements.find(({ sql }) =>
      sql.includes("FROM inbox_budget_reservations r JOIN inbox_items i"),
    );
    expect(reconcile, "reconcile reads the active reservations").toBeDefined();
    const steps = plan(db, reconcile!.sql, reconcile!.params);
    expect(
      {
        scans: fullScans(steps, ["r"]),
        partial: steps.some((step) => step.includes("INDEX inbox_reservations_active")),
      },
      "BUDGET_RECONCILE_READS_ACTIVE_RESERVATIONS_ONLY",
    ).toEqual({ scans: [], partial: true });

    // The span arm of `totals`, inbox/budget.ts: autonomous root runs of a three-day window.
    const totals = `SELECT run_id, started_at, NULL FROM activity_spans s WHERE origin = 'autonomous' AND parent_span_id IS NULL
      AND started_at >= ? AND started_at < ?
      AND NOT EXISTS (SELECT 1 FROM activity_run_rollups h WHERE h.run_id = s.run_id)
      AND NOT EXISTS (SELECT 1 FROM inbox_budget_reservations r WHERE r.run_id = s.run_id)`;
    const span = plan(db, totals, [0, 1]);
    expect(
      {
        scans: fullScans(span, ["s"]),
        indexed: span.some((step) =>
          step.startsWith("SEARCH s USING INDEX activity_spans_root_origin_started "),
        ),
      },
      "BUDGET_TOTALS_SEARCH_ROOT_SPANS",
    ).toEqual({ scans: [], indexed: true });
  } finally {
    db.close();
  }
});

test("the polled Activity inbox reads only unacknowledged intents, already in order (#6883)", () => {
  const db = createUiDb(":memory:");
  try {
    const notifier = createActivityNotifier({
      db,
      store: createActivityStore(db, { writer: "test" }),
      isWatched: () => false,
    });
    const reads = recorded(db, () => {
      notifier.inbox();
    }).filter(({ sql }) => sql.includes("FROM notification_intents"));
    expect(
      reads.map(({ sql, params }) => plan(db, sql, params)),
      "INBOX_READS_SEARCH_AN_INDEX",
    ).toEqual([
      ["SEARCH notification_intents USING INDEX idx_notification_intents_tag (tag>? AND tag<?)"],
      ["SCAN notification_intents USING INDEX idx_notification_intents_inbox"],
    ]);
  } finally {
    db.close();
  }
});

test("a voice conversation's start reads only the trimmed conversations' own tasks (#6884)", () => {
  const db = createUiDb(":memory:");
  try {
    const trim = recorded(db, () => {
      saveConversationEpoch(db, { id: "ithaca", principalId: "odysseus", epoch: 1 });
    }).filter(({ sql }) => sql.includes("conversation_tasks"));
    expect(trim.length, "the trim reads the tasks").toBe(1);
    const steps = plan(db, trim[0]!.sql, trim[0]!.params);
    expect(
      steps.filter((step) => /^(SCAN|SEARCH) (t|conversation_tasks)( |$)/.test(step)),
      "EPOCH_TRIM_SEARCHES_TASKS",
    ).toEqual([
      "SEARCH t USING INDEX sqlite_autoindex_conversation_tasks_3 (conversation_id=?)",
      // The foreign key's cascade.
      "SEARCH conversation_tasks USING COVERING INDEX sqlite_autoindex_conversation_tasks_3 (conversation_id=?)",
    ]);
  } finally {
    db.close();
  }
});

test("a draft save's byte total reads only draft and outgoing references and their files (#6885)", () => {
  const db = createUiDb(":memory:");
  try {
    const [total] = recorded(db, () => {
      draftReferencedBytes(db);
    });
    expect(
      plan(db, total!.sql, total!.params).filter((step) => /^(SCAN|SEARCH) /.test(step)),
      "DRAFT_BYTES_SEARCH_REFERENCES",
    ).toEqual([
      "SEARCH attachment_files USING INDEX sqlite_autoindex_attachment_files_1 (file_id=?)",
      "SEARCH attachment_refs USING INDEX attachment_refs_owner (owner=?)",
    ]);
  } finally {
    db.close();
  }
});

test("an upload's admission reads the pool's stored total, never the originals (#6886)", () => {
  const db = createUiDb(":memory:");
  try {
    const [charge] = recorded(db, () => {
      poolCharged(db);
    });
    const steps = plan(db, charge!.sql, charge!.params);
    expect(
      steps.filter((step) => /^(SCAN|SEARCH) attachment_(files|pool)( |$)/.test(step)),
      "POOL_CHARGE_READS_THE_TOTAL",
    ).toEqual(["SEARCH attachment_pool USING INTEGER PRIMARY KEY (rowid=?)"]);
  } finally {
    db.close();
  }
});

test("with the pool's total lost, one admission reads every original and none after it, refused or not (#6886)", () => {
  const db = createUiDb(":memory:");
  try {
    const owner = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus phone",
      ttlSeconds: 3600,
    }).id;
    const store = createDraftStore(db, { attachmentPoolBytes: 1000 });
    const log = {
      fileId: crypto.randomUUID(),
      sha256: "0".repeat(64),
      bytes: 900,
      storedName: "log.txt",
      incomingName: null,
      mediaType: "text/plain",
      kind: "text" as const,
      reader: "text" as const,
      trackRejected: false,
      track: null,
    };
    insertAttachment(db, "draft-pylos", log, owner, 1);
    db.run("DELETE FROM attachment_pool");
    const admit = (bytes: number) => {
      let outcome = "admitted";
      const statements = recorded(db, () => {
        try {
          store.reserveAttachment(owner, "draft-ithaca", { bytes, instanceId: "test" });
        } catch (error) {
          outcome = String(error);
        }
      });
      const scans = statements.filter(({ sql, params }) =>
        plan(db, sql, params).some((step) => /^SCAN attachment_files( |$)/.test(step)),
      );
      return [/space is full/.test(outcome) ? "refused" : outcome, scans.length];
    };
    expect([101, 101, 60, 41, 40].map(admit), "ORIGINALS_READ_ONCE").toEqual([
      ["refused", 1],
      ["refused", 0],
      ["admitted", 0],
      ["refused", 0],
      ["admitted", 0],
    ]);
  } finally {
    db.close();
  }
});

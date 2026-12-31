/**
 * What one damaged inbox row stops (`docs/decisions/sqlite-row-reads.md`).
 * Inbox records decide what autonomous work may read, spend and repeat, so a
 * read refuses a damaged one by name; it never reads as absent, free or
 * qualified.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";
import type { ModelPricing } from "../src/pricing/model-pricing.js";

import { ProviderThreadRefusedError } from "../src/brain/provider-mask-refusal.js";
import type { LogRecord } from "@opentelemetry/api-logs";
import type { InboxActionItem } from "@schlessera/brain-ui-sdk/protocol";
import { governancePolicyReaderFor } from "../src/brain/governance-policy.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createInboxBudget, type InboxBudgetOperation } from "../src/inbox/budget.js";
import { createInboxIntake } from "../src/inbox/intake.js";
import { inboxThreadAwaitingSettlement } from "../src/inbox/lifetime.js";
import { createActionNotifier } from "../src/inbox/notify.js";
import { admitOriginThread, recordInboxProvenance } from "../src/inbox/provenance.js";
import { createInboxStore } from "../src/inbox/store.js";
import { completedCallsForRun } from "../src/inbox/yield.js";

const NOW = Date.UTC(2026, 6, 12, 9);
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

/** Two arrivals; `circe` is the one a test damages. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "brain-inbox-rows-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "notes"));
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  const store = createInboxStore(db, { now: () => NOW });
  for (const id of ["aeolus", "circe"])
    store.ingest({
      threadId: id,
      itemId: `work-${id}`,
      dedupKey: `key-${id}`,
      stagingId: `staging-${id}`,
      source: "share",
      stakes: 2,
      expiresAt: NOW + 86_400_000,
    });
  return { root, db, store };
}
/** Write past the constraints, as an edit by hand or a corrupt page would. */
function damage(db: Database, sql: string, ...params: Array<string | number | Uint8Array>) {
  db.exec("PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF");
  db.query(sql).run(...params);
}
const decision = (thread: string, at: number): InboxActionItem => ({
  id: `decide-${thread}`,
  dedupKey: `decide-${thread}`,
  threadId: thread,
  queue: "actions",
  type: "approve",
  status: "pending",
  version: 1,
  createdAt: at,
  updatedAt: at,
  expiresAt: at + 86_400_000,
  payload: { title: `Odysseus: ${thread}`, detail: "Decide before the fleet sails." },
  options: [{ id: "dismiss", label: "Dismiss", effect: { kind: "dismiss" } }],
});
const RESERVATION = `INSERT INTO inbox_budget_reservations
  (id, operation_key, item_id, attempt, purpose, run_id, principal_id, model, billing_mode,
   local_day, reserve_kind, reserved_cost_usd, reserved_turns, status, started_at, runtime_acquired_at)
  VALUES ('r1', 'k1', 'work-circe', 1, 'execute', ?, 'odysseus', 'model', 'api',
          '2026-07-12', 'normal', ?, 1, 'active', ?, ?)`;

describe("inbox store", () => {
  test("a damaged thread is refused alone, and never published as a partial snapshot", () => {
    const { db, store } = setup();
    damage(db, "UPDATE inbox_threads SET deadline = 'unreadable' WHERE id = 'circe'");
    expect(() => store.getThread("circe")).toThrow(
      'The inbox thread row\'s column "deadline" must be a number or null, but it is text.',
    );
    expect(store.getThread("aeolus")?.id).toBe("aeolus");
    expect(() => store.snapshot()).toThrow(RowShapeError);
  });

  test("a damaged item, change and checkpoint are refused", () => {
    const { db, store } = setup();
    damage(db, "UPDATE inbox_items SET dedup_key = ? WHERE id = 'work-circe'", Buffer.from("k"));
    expect(() => store.getItem("work-circe")).toThrow(RowShapeError);
    expect(store.getItem("work-aeolus")?.id).toBe("work-aeolus");
    damage(db, "UPDATE inbox_changes SET seq = 'unreadable' WHERE change_id = 2");
    expect(() => store.changesSince(0)).toThrow(RowShapeError);
    damage(
      db,
      "INSERT INTO inbox_checkpoints VALUES ('c1', 'circe', NULL, NULL, 'unreadable', 1, 'run', '', '{}')",
    );
    expect(() => store.checkpoints("circe")).toThrow(RowShapeError);
    expect(store.checkpoints("aeolus")).toEqual([]);
  });
});

test("a damaged reservation is not a free hole in the budget", () => {
  const { db } = setup();
  const budget = createInboxBudget(db, {
    now: () => NOW,
    config: {
      spendUsd: 5,
      turns: 10,
      emergencySpendUsd: 0,
      emergencyTurns: 0,
      timeZone: "UTC",
      unpricedUsdPerToken: 0.01,
    },
    pricing: { resolve: () => null } as Pick<ModelPricing, "resolve">,
  });
  damage(db, RESERVATION, "run-1", "unreadable", NOW, NOW);
  const operation: InboxBudgetOperation = {
    purpose: "execute",
    runId: "run-2",
    principalId: "odysseus",
    model: "model",
    billingMode: "api",
    maximumTokens: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
  };
  expect(() => budget.claim("work-aeolus", operation, NOW + 60_000)).toThrow(RowShapeError);
  expect(db.query("SELECT count(*) AS n FROM inbox_budget_reservations").get()).toEqual({ n: 1 });
});

test("a damaged run never reads as settled or its calls as repeatable", () => {
  const { db } = setup();
  damage(db, RESERVATION, "run-1", 1, NOW, NOW);
  damage(db, "UPDATE inbox_budget_reservations SET status = ?", Buffer.from("settled"));
  expect(() => inboxThreadAwaitingSettlement(db, "circe")).toThrow(RowShapeError);
  damage(
    db,
    "INSERT INTO inbox_completed_tool_calls VALUES ('c1', 'work-circe', 'run-1', ?, '{}', 1)",
    Buffer.from("write"),
  );
  expect(() => completedCallsForRun(db, "run-1")).toThrow(RowShapeError);
});

test("a damaged provenance record leaves its thread refused", async () => {
  const { root, db, store } = setup();
  store.commit([{ kind: "item", item: decision("circe", NOW) }]);
  // Only the decision's text is left for the thread to show.
  db.query("UPDATE inbox_items SET deleted_at = ? WHERE id = 'work-circe'").run(NOW);
  recordInboxProvenance(db, { item: "decide-circe" }, { origin: "server" }, NOW);
  damage(db, RESERVATION, "run-1", 1, NOW, NOW);
  const admit = () =>
    admitOriginThread(db, root, {
      runId: "run-1",
      threadId: "circe",
      masked: ["me"],
      policyHash: governancePolicyReaderFor(root).load().hash,
    });
  // The record qualifies its thread, so what refuses below is the damage.
  expect((await admit()).threadId).toBe("circe");
  db.exec("DROP TRIGGER inbox_provenance_no_update");
  damage(db, "UPDATE inbox_provenance SET evidence = ?", Buffer.from("unreadable"));
  await expect(admit()).rejects.toBeInstanceOf(ProviderThreadRefusedError);
  // Text derived from the damaged subject gets no record either.
  recordInboxProvenance(
    db,
    { item: "work-aeolus" },
    { derivedFrom: { item: "decide-circe" } },
    NOW,
  );
  expect(db.query("SELECT count(*) AS n FROM inbox_provenance").get()).toEqual({ n: 1 });
});

test("a damaged intake receipt never frees its staged arrival for removal", async () => {
  const { root, db } = setup();
  const intake = createInboxIntake(db, root);
  cleanup.push(() => void intake.close());
  damage(
    db,
    `INSERT INTO inbox_intake_receipts
       (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state)
     VALUES (?, 'share', 'odysseus', 'key', 'hash', 1, ?, 'preparing')`,
    Buffer.from("staging-circe"),
    NOW * 2,
  );
  expect(() => intake.protectedIds()).toThrow(RowShapeError);
});

test("a damaged notice episode is left out and reported, and the others still notify", () => {
  const { db, store } = setup();
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3_600,
  });
  db.query(
    "INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, principal_id) VALUES ('https://push.example.test/raft', 'k', 'a', 1, ?)",
  ).run(owner.id);
  const now = Date.now();
  for (const id of ["aeolus", "circe"]) store.commit([{ kind: "item", item: decision(id, now) }]);
  // A blocking decision is due for a notice whatever its score.
  db.exec(`INSERT INTO inbox_action_contexts
    (item_id, class_key, evidence_boundary, suppression_until, reraise_condition, options_json, blocking_escalation)
    SELECT id, 'class', 'boundary', 0, 'none', '[]', 1 FROM inbox_items WHERE queue = 'actions'`);
  const records: LogRecord[] = [];
  const notices = createActionNotifier(db, {
    now: () => now,
    log: { emit: (record) => void records.push(record) },
  });
  db.exec("DROP TRIGGER inbox_notice_episode_identity");
  damage(
    db,
    "UPDATE inbox_notice_episodes SET started_at = 'unreadable' WHERE item_id = 'decide-circe'",
  );
  notices.enroll(now);
  notices.enroll(now);
  expect(
    db
      .query(
        "SELECT e.item_id FROM inbox_notice_constituents c JOIN inbox_notice_episodes e ON e.id = c.episode_id",
      )
      .all(),
  ).toEqual([{ item_id: "decide-aeolus" }]);
  expect(records.map((record) => record.attributes?.error)).toEqual([
    'The notice episode row\'s column "started_at" must be a number, but it is text.',
  ]);
});

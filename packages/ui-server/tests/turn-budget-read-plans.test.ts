/** The budget receipt reads one turn's, one session's and one day's rows through indexes (#4799). */
import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { createUiDb } from "../src/db/client.js";
import { legacyBudget } from "../src/brain/budget-coverage.js";
import { budgetLedger } from "../src/brain/turn-budgets.js";
import {
  budgetPolicy,
  DAY_START,
  HOUR,
  PREVIOUS_DAY,
  READ_AT,
  readBudgetHistory,
  seedBudgetHistory,
} from "./helpers/turn-budget-history.js";
import { queryPlan, recordStatements } from "./helpers/statement-recorder.js";

const GOLDEN = JSON.parse(
  readFileSync(new URL("./fixtures/turn-budget-history.golden.json", import.meta.url), "utf8"),
);

/** History in other sessions on other days, which no scope of today's receipt selects. */
function seedUnrelated(db: Database, turns: number) {
  const usage = db.query(
    "INSERT INTO turn_budget_usage(turn_id,session_id,started_at,cost_usd,cost_lower_bound,pricing_estimate,tokens,observed_at) VALUES(?,?,?,0.01,0.01,0,10,?)",
  );
  const days = db.query(
    "INSERT INTO turn_budget_days(turn_id,day_start,cost_usd,cost_lower_bound,tokens) VALUES(?,?,0.01,0.01,10)",
  );
  const rollup = db.query(
    "INSERT INTO activity_run_rollups(run_id,origin,name,session_id,started_at,cost_usd,input_tokens) VALUES(?,'session','invoke_agent',?,?,0.01,10)",
  );
  db.transaction(() => {
    for (let i = 0; i < turns; i++) {
      const day = PREVIOUS_DAY - (1 + (i % 300)) * 24 * HOUR,
        started = day + HOUR;
      usage.run(`voyage-${i}`, `aeaea-${i % 50}`, started, started);
      days.run(`voyage-${i}`, day);
      rollup.run(`legacy-voyage-${i}`, `aeaea-${i % 50}`, started);
    }
  })();
}

test("compute coverage preserves every original receipt and day observation for legacy clients (#4799, #3349)", () => {
  const db = createUiDb(":memory:");
  try {
    // Every receipt is read on a day with both active and settled compute.
    // Keep the original golden intact, including every price and scope.
    const { receipts, apify, day } = readBudgetHistory(db, seedBudgetHistory(db));
    for (const receipt of Object.values(receipts)) {
      expect(receipt.coverage, "COMPUTE_DAY_COVERAGE").toBe(
        "Built-in inference, relayed brain CLI providers and hosted compute jobs; other provider and tool spend is not metered",
      );
    }
    expect(apify.coverage, "COMPUTE_APIFY_COVERAGE").toBe(
      "Built-in inference, relayed brain CLI providers, hosted compute jobs and Apify runs this host admitted; other provider and tool spend is not metered",
    );
    expect(
      {
        receipts: Object.fromEntries(
          Object.entries(receipts).map(([id, receipt]) => [id, legacyBudget(receipt)]),
        ),
        apify: legacyBudget(apify),
        day,
      },
      "LEGACY_COMPUTE_HISTORY",
    ).toEqual(GOLDEN);
  } finally {
    db.close();
  }
});

test("one read returns each UTC day's slices and their all-day totals together", () => {
  const db = createUiDb(":memory:");
  try {
    seedBudgetHistory(db);
    const recorded = recordStatements(db);
    // On the start day a later response must not be added as a residual.
    const day = budgetLedger(recorded.db).dayObservation(budgetPolicy(), PREVIOUS_DAY, null);
    expect(day).toMatchObject({ costUsd: 0.7, tokens: 700 });
    const slices = recorded.statements.filter(
      ({ sql }) =>
        /FROM turn_budget_days\b/.test(sql) &&
        !/FROM (activity_run_rollups|turn_budget_usage)\b/.test(sql),
    );
    expect(slices.map(({ rows }) => rows)).toEqual([1]);
    expect(queryPlan(db, slices[0]!).filter((step) => step.startsWith("SCAN "))).toEqual([]);
  } finally {
    db.close();
  }
});

/** Every distinct SELECT behind two receipts and a day observation. */
function budgetReads(db: Database) {
  seedBudgetHistory(db);
  seedUnrelated(db, 20);
  const recorded = recordStatements(db),
    ledger = budgetLedger(recorded.db),
    policy = budgetPolicy();
  for (const id of ["telemachus", "eumaeus"]) ledger.receipt(id, policy, READ_AT, null);
  ledger.dayObservation(policy, READ_AT, null);
  return [
    ...new Map(
      recorded.statements.filter((s) => /^\s*SELECT/i.test(s.sql)).map((s) => [s.sql, s]),
    ).values(),
  ];
}

/**
 * Every step that reads a table. A plan names an aliased table by its alias,
 * so matching table names would miss it. Only a subquery's own rows, which
 * SQLite shows in parentheses, are not a table.
 */
const tableSteps = (db: Database, reads: ReturnType<typeof budgetReads>) =>
  reads.flatMap((read) =>
    queryPlan(db, read)
      .filter((step) => /^(SCAN|SEARCH) (?!\(subquery-\d+\)$)/.test(step))
      .map((step) => ({ sql: read.sql.replace(/\s+/g, " ").slice(0, 80), step })),
  );
const unindexed = (steps: ReturnType<typeof tableSteps>) =>
  steps
    .map(({ step }) => step)
    .filter((step) => !/^SEARCH \w+ USING (COVERING )?INDEX /.test(step));

test("every budget read of a receipt and a day observation searches an index, never scans a table (#4799)", () => {
  const db = createUiDb(":memory:");
  try {
    const reads = budgetReads(db);
    expect(reads.length).toBeGreaterThanOrEqual(5);
    const steps = tableSteps(db, reads);
    // The day's turn ids, the session's rows and the day's per-turn totals each have their own index.
    expect(steps.some(({ step }) => step.includes("turn_budget_days_day (day_start=?)"))).toBe(
      true,
    );
    expect(
      steps.some(({ step }) => step.includes("idx_activity_rollups_session (session_id=?)")),
    ).toBe(true);
    expect(
      steps.some(({ step }) =>
        step.includes("turn_budget_usage_started (started_at>? AND started_at<?)"),
      ),
    ).toBe(true);
    expect(unindexed(steps), "BUDGET_READS_INDEXED").toEqual([]);
  } finally {
    db.close();
  }
});

/** Each index a budget read needs, and the name its table has in that read's plan. */
const READ_INDEXES = [
  ["compute_budget_charges_turn", "compute_budget_charges"],
  ["compute_budget_charges_session", "compute_budget_charges"],
  ["compute_budget_charges_day", "compute_budget_charges"],
  ["compute_budget_reservations_turn", "r"],
  ["compute_budget_reservations_session", "r"],
  ["compute_budget_reservations_day", "r"],
  ["provider_relay_usage_turn", "provider_relay_usage"],
  ["provider_relay_usage_day", "provider_relay_usage"],
  ["turn_budget_usage_session", "turn_budget_usage"],
  ["turn_budget_usage_started", "turn_budget_usage"],
  ["turn_budget_days_day", "d"],
  ["idx_activity_rollups_session", "activity_run_rollups"],
  ["idx_activity_rollups_started", "activity_run_rollups"],
] as const;

for (const [index, name] of READ_INDEXES)
  test(`the budget read check catches a missing ${index} (#3347)`, () => {
    const db = createUiDb(":memory:");
    try {
      const reads = budgetReads(db);
      const { sql } = db
        .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(index) as { sql: string };
      db.exec(`DROP INDEX ${index}`);
      expect(
        unindexed(tableSteps(db, reads)).filter((step) => step.split(" ")[1] === name),
        "MISSING_INDEX_CAUGHT",
      ).not.toEqual([]);
      db.exec(sql);
      expect(unindexed(tableSteps(db, reads)), "RESTORED_INDEX_SEARCHED").toEqual([]);
    } finally {
      db.close();
    }
  });

test("one completed response runs the same statements however much unrelated history the host holds (#4799)", () => {
  const count = (unrelated: number, sameDay: number) => {
    const db = createUiDb(":memory:");
    try {
      seedUnrelated(db, unrelated);
      const ledger = budgetLedger(db),
        policy = budgetPolicy();
      for (let i = 0; i < sameDay; i++) {
        ledger.begin(`suitor-${i}`, `suitors-${i}`, policy, DAY_START + HOUR + i * 60_000);
        ledger.observe(
          `suitor-${i}`,
          policy,
          { cost: 0.1, tokens: 10, estimate: 0, partialCost: null },
          DAY_START + HOUR + i * 60_000 + 1_000,
        );
      }
      ledger.begin("odysseus", "ithaca", policy, DAY_START + 2 * HOUR);
      const recorded = recordStatements(db);
      budgetLedger(recorded.db).observe(
        "odysseus",
        policy,
        { cost: 0.2, tokens: 20, estimate: 0, partialCost: null },
        DAY_START + 2 * HOUR + 60_000,
      );
      return recorded.statements.length;
    } finally {
      db.close();
    }
  };
  const small = count(10, 1);
  expect(small).toBeGreaterThan(0);
  expect(count(1_000, 6)).toBe(small);
});

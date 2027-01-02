import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createHostExecution } from "../src/brain/host-execution.js";
import {
  ALIAS_CHECK_BUDGET_MS,
  BOOT_ALIAS_CHECK_BUDGET_MS,
  operationalStateRefusal,
  type OperationalStateLayout,
} from "../src/brain/operational-state.js";
import { writeCronRecord } from "../src/cron/record.js";
import { createUiDb } from "../src/db/client.js";
import { createTestApp } from "./helpers/test-app.js";

// More entries than one walk reads before its time budget counts (#4499).
const DIRECTORIES = 101,
  FILES = 2_000;
let root: string, state: string, brain: string;
const layout = () => ({
  brainPath: brain,
  privateStatePaths: [{ setting: "journal", path: state }],
});

beforeAll(() => {
  root = mkdtempSync("/var/tmp/odysseus-large-state-");
  state = join(root, "state");
  brain = join(root, "brain");
  for (const tree of [state, brain])
    for (let d = 0; d < DIRECTORIES; d++) {
      const directory = join(tree, `fleet-${d}`);
      mkdirSync(directory, { recursive: true });
      // Links to one file: as many entries, without an inode for each.
      closeSync(openSync(`${directory}/0`, "w"));
      for (let f = 1; f < FILES; f++) linkSync(`${directory}/0`, `${directory}/${f}`);
    }
  // A second name outside the brain makes the brain walk necessary.
  writeFileSync(join(state, "log"), "private journal object");
  linkSync(join(state, "log"), join(root, "outside"));
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }), 60_000);

test("a stable tree above the untimed entries verifies in one attempt", () => {
  const counts = { scans: 0, entries: 0 };
  // The time budget has its own test; this one is about finishing at all.
  expect(
    operationalStateRefusal(layout(), counts, 60_000),
    "LARGE_STABLE_TREE_VERIFIES",
  ).toBeUndefined();
  expect(counts.entries, "BOTH_LARGE_TREES_ARE_READ_ONCE").toBe(2 * DIRECTORIES * (FILES + 1) + 1);
}, 60_000);

test("a large tree beyond its time budget is unverified, without another attempt", () => {
  const counts = { scans: 0, entries: 0 };
  expect(
    operationalStateRefusal(layout(), counts, 0),
    "EXHAUSTED_BUDGET_IS_NEVER_CLEAN",
  ).toMatchObject({
    available: false,
    reason: "private_state_unverified",
    detail: expect.stringContaining("exceeds its time budget"),
  });
  expect(counts.scans, "EXHAUSTED_BUDGET_IS_NOT_RETRIED").toBe(1);
}, 60_000);

test("a real alias in a large tree still refuses", () => {
  linkSync(join(state, "log"), join(brain, "alias"));
  try {
    expect(
      operationalStateRefusal(layout(), undefined, 60_000),
      "LARGE_TREE_ALIAS_REFUSES",
    ).toMatchObject({ available: false, reason: "private_state_in_brain" });
  } finally {
    rmSync(join(brain, "alias"));
  }
}, 60_000);

/** Every look at the clock costs `ms`, so a walk past the untimed entries takes a known time. */
async function slowClock<T>(ms: number, body: () => T | Promise<T>): Promise<T> {
  const real = performance.now.bind(performance);
  let added = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => real() + (added += ms));
  try {
    return await body();
  } finally {
    clock.mockRestore();
  }
}
/** A walk looks at the clock every 1,024 entries past the untimed ones: twice for each of these trees. */
const STEP = 6_000;

test("starting a process gives every repeat of its check the startup budget", async () => {
  const dbPath = join(root, "ui.db");
  createUiDb(dbPath).close();
  await slowClock(STEP, async () => {
    expect(
      operationalStateRefusal(layout(), undefined, ALIAS_CHECK_BUDGET_MS)?.detail,
      "THE_TREE_NEEDS_MORE_THAN_AN_ADMISSIONS_BUDGET",
    ).toContain("exceeds its time budget");
    expect(
      operationalStateRefusal(layout(), undefined, BOOT_ALIAS_CHECK_BUDGET_MS),
      "THE_TREE_FITS_THE_STARTUP_BUDGET",
    ).toBeUndefined();
    const execution = createHostExecution({ ...layout(), dbPath });
    execution.release();
    const reports: string[] = [];
    let written: Database | undefined;
    writeCronRecord(
      { ...layout(), dbPath, hostQualified: true, report: (line) => reports.push(line) },
      "expected cron jobs",
      (db) => (written = db),
    );
    expect(reports, "THE_CRON_RECORD_GETS_THE_STARTUP_BUDGET").toEqual([]);
    expect(written).toBeDefined();
  });
}, 60_000);

test("a server boots on a tree that only its startup budget can verify", async () => {
  let boot: OperationalStateLayout | undefined;
  const t = await slowClock(STEP, () =>
    createTestApp({
      prepare(brain, dbPath) {
        const journal = `${dbPath}.journal`;
        mkdirSync(journal, { mode: 0o700 });
        for (let d = 0; d < DIRECTORIES; d++) {
          const directory = join(journal, `fleet-${d}`);
          mkdirSync(directory, { recursive: true });
          closeSync(openSync(`${directory}/0`, "w"));
          for (let f = 1; f < FILES; f++) linkSync(`${directory}/0`, `${directory}/${f}`);
        }
        boot = {
          brainPath: brain,
          dbPath,
          privateStatePaths: [{ setting: "turn journal", path: journal }],
        };
      },
    }),
  );
  try {
    expect(
      await slowClock(STEP, () => operationalStateRefusal(boot!)?.reason),
      "AN_ADMISSION_CANNOT_VERIFY_IT",
    ).toBe("private_state_unverified");
    expect((await t.fetch("/api/health")).status, "THE_WHOLE_BOOT_PASSES").toBe(200);
  } finally {
    await t.teardown();
  }
}, 180_000);

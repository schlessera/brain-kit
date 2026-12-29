import { afterAll, beforeAll, expect, test } from "bun:test";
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
import { operationalStateRefusal } from "../src/brain/operational-state.js";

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

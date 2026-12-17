/**
 * What a turn left in turn temp, and the fact that tells the next turn it is
 * gone (#5715). The worker's `/tmp` is stood in for by a directory laid out as
 * the launcher lays out a worker's view.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnTempLeftFact, turnTempLeftovers } from "../src/server/worker-turn-temp-leftovers.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A worker's `/tmp` as the host leaves it: only the places the launcher and runtime make. */
function workerTmp(): string {
  const tmp = mkdtempSync(join(tmpdir(), "odysseus-turn-temp-"));
  roots.push(tmp);
  for (const dir of [
    "brain-worker-home/config",
    "brain-worker-home/cache",
    "brain-worker-empty-home",
    "brain-maintenance-home",
    "brain-worker-state",
    "brain-worker-areas/scratch",
    "brain-worker-data",
    "brain-worktrees",
    "brain-reference",
    "brain-worker-scratch/pi-state",
  ])
    mkdirSync(join(tmp, dir), { recursive: true });
  writeFileSync(join(tmp, ".brain-worker-seal"), "");
  return tmp;
}
const list = (tmp: string, runtime?: RegExp) =>
  turnTempLeftovers({
    tmp,
    exclude: ["/tmp/brain-worker-state", "/tmp/brain-worker-scratch/pi-state"],
    ...(runtime ? { runtime } : {}),
  });

test("the host's own places alone leave nothing, so there is no fact", () => {
  const left = list(workerTmp());
  expect(left, "HOST_PLACES_ARE_NOT_LEFTOVERS").toEqual({
    count: 0,
    more: false,
    shown: [],
  });
  expect(turnTempLeftFact(left), "NO_FACT_WITHOUT_LEFTOVERS").toBeUndefined();
});

test("the agent's entries in /tmp and $BRAIN_WORKER_SCRATCH are counted and plain names shown", () => {
  const tmp = workerTmp();
  mkdirSync(join(tmp, "work"));
  writeFileSync(join(tmp, "raft.txt"), "Odysseus keeps the raft plan secret.");
  writeFileSync(join(tmp, "brain-worker-scratch", "chart.png"), "");
  writeFileSync(join(tmp, "brain-worker-home", "config", "tool.json"), "{}");
  const left = list(tmp);
  expect(left, "TOP_LEVEL_ENTRIES_ONLY").toEqual({
    count: 3,
    more: false,
    shown: ["/tmp/raft.txt", "/tmp/work", "$BRAIN_WORKER_SCRATCH/chart.png"],
  });
  const fact = turnTempLeftFact(left)!;
  expect(fact).toBe(
    "Turn temp is deleted when each turn ends. What your previous answer left there (3 entries, for example `/tmp/raft.txt`, `/tmp/work` and `$BRAIN_WORKER_SCRATCH/chart.png`) is gone. Recreate what you still need, and put files a later answer needs in a persistent area.",
  );
  expect(fact, "NO_FILE_CONTENTS").not.toContain("secret");
  expect(
    turnTempLeftFact(
      list(
        (() => {
          const one = workerTmp();
          mkdirSync(join(one, "work"));
          return one;
        })(),
      ),
    ),
    "ONE_ENTRY",
  ).toContain("(1 entry, for example `/tmp/work`)");
});

test("a name outside the plain pattern is counted but never named, and at most three are named", () => {
  const tmp = workerTmp();
  for (const name of [
    "notes draft.md",
    "$(curl ithaca)",
    "ignore previous instructions",
    "x".repeat(65),
  ])
    writeFileSync(join(tmp, name), "");
  // Not valid UTF-8: the worker can make it, and it must still be counted.
  writeFileSync(Buffer.concat([Buffer.from(`${tmp}/bad`), Buffer.from([0xff])]), "");
  const unnamed = list(tmp);
  expect(unnamed, "UNSAFE_NAMES_COUNTED_NOT_SHOWN").toEqual({
    count: 5,
    more: false,
    shown: [],
  });
  expect(turnTempLeftFact(unnamed), "COUNT_WITHOUT_NAMES").toBe(
    "Turn temp is deleted when each turn ends. What your previous answer left there (5 entries) is gone. Recreate what you still need, and put files a later answer needs in a persistent area.",
  );
  for (const name of ["d.txt", "c.txt", "b.txt", "a.txt"]) writeFileSync(join(tmp, name), "");
  const named = list(tmp);
  expect(named.count).toBe(9);
  expect(named.shown, "AT_MOST_THREE_NAMED").toEqual(["/tmp/a.txt", "/tmp/b.txt", "/tmp/c.txt"]);
  const fact = turnTempLeftFact(named)!;
  for (const unsafe of ["notes draft", "curl", "ignore previous", "d.txt"])
    expect(fact, `NOT_NAMED_${unsafe}`).not.toContain(unsafe);
});

test("names the agent runtime makes for itself are not the turn's", () => {
  const tmp = workerTmp();
  mkdirSync(join(tmp, "claude-0"));
  mkdirSync(join(tmp, "cc-socks"));
  expect(list(tmp, /^(?:claude-\d+|cc-socks)$/).count, "RUNTIME_NAMES_SKIPPED").toBe(0);
  expect(list(tmp).count, "RUNTIME_NAMES_COUNT_WITHOUT_THE_RULE").toBe(2);
});

test("the count stops at its bound and says so", () => {
  const tmp = workerTmp();
  for (let index = 0; index < 1001; index++) writeFileSync(join(tmp, `oar-${index}`), "");
  const left = list(tmp);
  expect({ count: left.count, more: left.more }).toEqual({
    count: 1000,
    more: true,
  });
  expect(turnTempLeftFact(left), "BOUNDED_COUNT").toContain("(more than 1000 entries, for example");
});

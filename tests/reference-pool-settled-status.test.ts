import { expect, test } from "bun:test";
import type { NativePoolStatus } from "../packages/host-runtime/src/server/native-brain-manager-protocol";
import {
  CHANGING_POOL,
  expectPoolReclaimed,
  expectSettledPool,
  type FinalPoolSample,
} from "../scripts/native-proof/reference-worktree-release";

type Refusal = NativePoolStatus["refusal"];
const LABEL = "REFERENCE_ACCESS_CRASH_RECONCILED";
const changing: Refusal = { code: "changing", message: CHANGING_POOL };

/** Answers `answers` in order, then its last one for ever. */
async function assess(answers: Refusal[]) {
  let reads = 0;
  const notes: Record<string, unknown>[] = [];
  let failure: string | null = null;
  try {
    await expectSettledPool(
      async () => ({ refusal: answers[Math.min(reads++, answers.length - 1)]! }),
      (_kind, facts) => notes.push(facts),
      LABEL,
    );
  } catch (error) {
    failure = String(error);
  }
  return { reads, failure, attempts: notes.map((note) => note.attempt) };
}

test("a pool that settles within three more reads passes, and every read is recorded", async () => {
  expect(await assess([null])).toEqual({ reads: 1, failure: null, attempts: [0] });
  expect(await assess([changing, changing, changing, null])).toEqual({
    reads: 4,
    failure: null,
    attempts: [0, 1, 2, 3],
  });
});

test("a pool that keeps changing fails the named assertion after four reads", async () => {
  const { reads, failure } = await assess([changing]);
  expect(reads, "SETTLED_POOL_READ_BOUND").toBe(4);
  expect(failure).toContain(LABEL);
});

test("every other refusal fails the named assertion on the read that saw it", async () => {
  const others: Refusal[] = [
    { code: "unknown", message: CHANGING_POOL },
    { code: "changing", message: "The pool is changing for another reason." },
    { code: "capacity", message: "The pool is full." },
    { code: "unsupported", message: "The pool is not qualified." },
  ];
  for (const other of others) {
    const first = await assess([other, null]);
    expect(first.reads, `SETTLED_POOL_OTHER_REFUSAL_NOT_RETRIED ${other!.code}`).toBe(1);
    expect(first.failure).toContain(LABEL);
    const later = await assess([changing, other, null]);
    expect(later.reads).toBe(2);
    expect(later.failure).toContain(LABEL);
  }
});

const limit = 4 * 1024 ** 2;
const excess = 67_207_168;
const settled = 98_304;
const finalLabel = "REFERENCE_POOL_ALL_RECLAIMED";
function sample(delta: number, baseline = 327_680): FinalPoolSample {
  return {
    fsid: "ithaca",
    qualified: true,
    refusal: null,
    accounting: { chargedBytes: baseline + delta, pendingBytes: 0 },
    counts: { reserved: 0, writable: 0, sealed: 0, deleting: 0, deleted: 0, reclaimed: 28 },
    identities: 28,
  };
}

async function observe(samples: FinalPoolSample[], baseline = 327_680) {
  let reads = 0;
  const waits: number[] = [];
  const observations: Record<string, unknown>[] = [];
  const finals: Record<string, unknown>[] = [];
  let failure: string | null = null;
  try {
    await expectPoolReclaimed(
      "ithaca",
      baseline,
      async () => {
        const current = samples[reads++];
        if (!current) throw Error("unexpected sample");
        return current;
      },
      (kind, facts) => {
        if (kind === "final-observation") observations.push(facts);
        if (kind === "final") finals.push(facts);
      },
      async (ms) => {
        waits.push(ms);
      },
    );
  } catch (error) {
    failure = String(error);
  }
  return { reads, waits, observations, finals, failure };
}

test("final pool evidence retains the excess and the settled charge from their own reads", async () => {
  const first = sample(excess),
    last = sample(settled);
  const result = await observe([first, last]);
  expect(result.failure, "REFERENCE_POOL_EXCESS_SETTLED").toBeNull();
  expect(result.reads).toBe(2);
  expect(result.waits).toEqual([250]);
  expect(result.observations).toMatchObject([
    { attempt: 1, delta: excess, status: first },
    { attempt: 2, delta: settled, status: last },
  ]);
  expect(result.finals).toEqual([
    { baseline: 327_680, final: 425_984, counts: last.counts, firstDelta: excess, attempts: 2 },
  ]);
});

test("persistent final excess fails at sample 21 even if sample 22 would pass", async () => {
  for (const delta of [excess, limit + 1]) {
    const high = sample(delta);
    const result = await observe([...Array<FinalPoolSample>(21).fill(high), sample(settled)]);
    expect(result.failure ?? "", "REFERENCE_POOL_PERSISTENT_EXCESS").toContain(finalLabel);
    expect(result.reads).toBe(21);
    expect(result.observations).toHaveLength(21);
    expect(result.waits).toEqual(Array(20).fill(250));
    expect(result.finals).toHaveLength(1);
  }
});

test("both 4 MiB boundaries pass immediately and a larger decrease fails immediately", async () => {
  const baseline = 2 * limit;
  for (const delta of [limit, 0, -limit, -limit - 1]) {
    const result = await observe([sample(delta, baseline), sample(settled, baseline)], baseline);
    if (delta < -limit)
      expect(result.failure ?? "", "REFERENCE_POOL_UNDERSHOOT").toContain(finalLabel);
    else expect(result.failure).toBeNull();
    expect(result.reads).toBe(1);
    expect(result.waits).toEqual([]);
  }
});

test("failed pool evidence stops measurement even after an initial excess", async () => {
  const high = sample(excess);
  const invalid: [Partial<FinalPoolSample>, string][] = [
    [{ refusal: changing }, "QUALIFIED_DURING_CASE"],
    [{ qualified: false }, "FINAL_QUALIFIED"],
    [{ fsid: "troy" }, "FINAL_IDENTITY"],
    [{ accounting: null }, "FINAL_ACCOUNTING"],
    [{ accounting: { chargedBytes: 67_534_848, pendingBytes: 1 } }, "FINAL_NO_PENDING"],
  ];
  for (const state of ["reserved", "writable", "sealed", "deleting", "deleted"])
    invalid.push([{ counts: { ...high.counts, [state]: 1, reclaimed: 27 } }, "FINAL_ROOTS"]);
  for (const [change, assertion] of invalid) {
    const bad = { ...high, ...change };
    for (const prefix of [[], [high]]) {
      const result = await observe([...prefix, bad, sample(settled)]);
      expect(result.failure ?? "").toContain(assertion);
      expect(result.reads).toBe(prefix.length + 1);
      expect(result.observations.at(-1)?.status).toBe(bad);
      expect(result.finals).toEqual([]);
    }
  }
});

import { expect, test } from "bun:test";
import type { NativePoolStatus } from "../packages/host-runtime/src/server/native-brain-manager-protocol";
import {
  CHANGING_POOL,
  expectSettledPool,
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

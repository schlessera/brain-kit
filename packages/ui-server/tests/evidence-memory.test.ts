/**
 * The export's memory contract (#1767 rev 5.4). The ledger says what the code
 * holds, and the engine's own counters after the job's own collections catch
 * a buffer the ledger was told was released. Neither is a claim about
 * resident memory. The tests add no collection of their own, and the measured
 * job runs in its own process.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { VALUE_CHUNK_BYTES } from "../src/db/evidence-activity.js";
import { SLOT_BYTES, type CheckpointKind } from "../src/session-evidence/memory.js";
import { PiBranchIndex } from "../src/session-evidence/pi-index.js";
import { DEFAULT_EVIDENCE_POLICY, type EvidencePolicy } from "../src/session-evidence/policy.js";
import type { MemoryMeasurement, Sample } from "./fixtures/evidence-memory-probe.js";
import { EvidenceHost, lines, piHeader, piMessage } from "./helpers/evidence-fixture.js";

const MIB = 1024 * 1024;
let host: EvidenceHost;
beforeEach(() => {
  host = new EvidenceHost();
});
afterEach(() => host.close());

/** The bound each phase may reach, from the parts it is allowed to hold. */
function memoryLimits(policy: EvidencePolicy, pi: boolean) {
  const shared =
    SLOT_BYTES.tokenizer +
    SLOT_BYTES.coverage +
    (pi ? PiBranchIndex.bytes(policy.indexEntries) : 0);
  return {
    transcript: shared + policy.recordBytes + SLOT_BYTES.io,
    activity: shared + SLOT_BYTES.page + VALUE_CHUNK_BYTES + SLOT_BYTES.output,
  };
}

test("each phase holds what its limits say, and the transcript's memory is gone before Activity opens", async () => {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures/evidence-memory-probe.ts")],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, err).toBe(0);
  const { samples, peak, activitySlots, due } = JSON.parse(out) as MemoryMeasurement;
  for (const value of [samples[0]!.extra, samples[0]!.arrays]) expect(value).toBeNumber();
  const limits = memoryLimits(DEFAULT_EVIDENCE_POLICY, true),
    index = PiBranchIndex.bytes(DEFAULT_EVIDENCE_POLICY.indexEntries);
  expect([Math.ceil(limits.transcript / MIB), Math.ceil(limits.activity / MIB)]).toEqual([26, 11]);
  expect(peak.transcript).toBeLessThanOrEqual(limits.transcript);
  expect(peak.activity).toBeLessThanOrEqual(limits.activity);
  expect(activitySlots.filter((slot) => slot.startsWith("tx."))).toEqual([]);

  const [admission, end, dropped, ...intervals] = samples as [Sample, Sample, Sample, ...Sample[]];
  expect(samples.slice(0, 3).map(({ kind }) => kind)).toEqual([
    "admission",
    "transcript-end",
    "transcript-dropped",
  ]);
  // At the end of the pass the record buffer is still held, or the next lines prove nothing.
  expect(end.extra - admission.extra).toBeGreaterThan(DEFAULT_EVIDENCE_POLICY.recordBytes);
  expect(end.extra - admission.extra).toBeLessThanOrEqual(limits.transcript + MIB);
  expect(dropped.extra - admission.extra).toBeLessThanOrEqual(index + MIB);
  expect(dropped.extra - admission.extra).toBeGreaterThan(index - MIB);

  expect(intervals.map(({ kind }) => kind)).toEqual(
    Array.from({ length: due }, () => "interval" as const),
  );
  expect(intervals.length).toBeGreaterThanOrEqual(2);
  for (const at of intervals) {
    expect(at.extra - admission.extra).toBeLessThanOrEqual(limits.activity + MIB);
    // The chunk being read and the writer's buffer.
    expect(at.arrays - dropped.arrays).toBeLessThanOrEqual(3);
  }
}, 60_000);

test("a collection runs after every 32 MiB that zlib returned", async () => {
  const text = "s".repeat(8 * MIB);
  const source = lines([
    piHeader(),
    ...Array.from({ length: 10 }, (_, index) =>
      piMessage(`e${index}`, null, 1, { role: "user", content: text }),
    ),
  ]);
  const kinds: CheckpointKind[] = [];
  await host.prepare(source, {
    kind: "claude-jsonl-gz",
    instruments: { onCheckpoint: (kind) => kinds.push(kind) },
  });
  expect(kinds).toEqual([
    "admission",
    "interval",
    "interval",
    "transcript-end",
    "transcript-dropped",
  ]);
}, 60_000);

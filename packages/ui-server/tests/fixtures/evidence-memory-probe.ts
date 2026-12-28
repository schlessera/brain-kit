/**
 * Measures one export's memory in a process of its own (#2776): the engine's
 * counters are the whole process's, so another test file's buffers, freed or
 * made meanwhile, would be counted as the export's. Prints one JSON line.
 */
import { heapStats } from "bun:jsc";
import { INLINE_BYTES } from "../../src/db/evidence-activity.js";
import {
  CHECKPOINT_BYTES,
  type CheckpointKind,
  type MemorySlot,
} from "../../src/session-evidence/memory.js";
import { DEFAULT_EVIDENCE_POLICY } from "../../src/session-evidence/policy.js";
import type { EvidenceSink } from "../../src/session-evidence/writer.js";
import { EvidenceHost, lines, piHeader, piMessage } from "../helpers/evidence-fixture.js";

const MIB = 1024 * 1024;
export interface Sample {
  readonly kind: CheckpointKind;
  readonly extra: number;
  readonly arrays: number;
}
const sample = (kind: CheckpointKind): Sample => {
  const { extraMemorySize, objectTypeCounts } = heapStats();
  return { kind, extra: extraMemorySize, arrays: objectTypeCounts.Uint8Array! };
};

/** Drops the file, so the test itself holds none of what it measures. */
const discard: EvidenceSink = { write() {}, truncate() {} };

/** One Pi job with a record at the cap and Activity values at theirs. */
async function measure(host: EvidenceHost) {
  const wide = "λ".repeat(INLINE_BYTES / 2);
  host.root("run-1", { outcome_reason: "x".repeat(15 * MIB), model: wide, job_name: wide });
  for (let index = 0; index < 4; index++)
    host.root(`run-${index + 2}`, { outcome_reason: "y".repeat(15 * MIB) });
  // Rows whose every text column is as wide as a row may carry.
  for (let index = 0; index < 600; index++)
    host.span({
      span_id: `wide-${index}`,
      run_id: "run-2",
      parent_span_id: wide,
      outcome_reason: wide,
      model: wide,
      job_name: wide,
    });
  const text = "s".repeat(DEFAULT_EVIDENCE_POLICY.recordBytes - 400);
  const source = lines([piHeader(), piMessage("e1", null, 1, { role: "user", content: text })]);
  const samples: Sample[] = [],
    peak = { transcript: 0, activity: 0 },
    activitySlots = new Set<MemorySlot>();
  // What the driver returned since the last collection, and how often that reached the interval.
  let since = 0,
    due = 0;
  await host.prepare(source, {
    kind: "pi-jsonl",
    sink: Object.assign(discard, { bytes: () => new TextEncoder().encode("{}") }) as never,
    // The job's own policy: a real collection at every checkpoint.
    collect: true,
    instruments: {
      onCheckpoint: (kind) => samples.push(sample(kind)),
      onMemory: (phase, total, slots) => {
        peak[phase] = Math.max(peak[phase], total);
        if (phase === "activity") for (const slot of slots) activitySlots.add(slot);
      },
      activity: {
        value: (value) => {
          since +=
            value instanceof Uint8Array
              ? value.length
              : typeof value === "string"
                ? value.length * 2
                : 8;
          if (since < CHECKPOINT_BYTES) return;
          since = 0;
          due++;
        },
      },
    },
  });
  return { samples, peak, activitySlots: [...activitySlots], due };
}
export type MemoryMeasurement = Awaited<ReturnType<typeof measure>>;

if (import.meta.main) {
  const host = new EvidenceHost();
  try {
    console.log(JSON.stringify(await measure(host)));
  } finally {
    host.close();
  }
}

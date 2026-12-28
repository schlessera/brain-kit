import { EVIDENCE_CHUNK_BYTES } from "@schlessera/brain-ui-sdk/server";
import { INLINE_BYTES, VALUE_CHUNK_BYTES } from "../db/evidence-activity.js";
import { PiBranchIndex } from "./pi-index.js";
import type { EvidencePolicy } from "./policy.js";
import { WRITE_BUFFER_BYTES } from "./writer.js";

/**
 * Memory accounting for one export job (rev 5.4). It covers what this code
 * keeps a reference to. Memory waiting for the collector, SQLite's own heap
 * and the process's resident size are outside it, and nothing here claims
 * otherwise.
 */
export type MemorySlot =
  | "tx.record"
  | "tx.io"
  | "index"
  | "tok"
  | "cov"
  | "act.page"
  | "act.chunk"
  | "act.out";

const KIB = 1024;
/** Fixed charges for objects whose size is bounded by construction, not measured. */
export const SLOT_BYTES = {
  /** One read chunk, zlib's window and one output chunk, and the write buffer. */
  io: EVIDENCE_CHUNK_BYTES + 96 * KIB + WRITE_BUFFER_BYTES,
  /** Two machines, each a 257-byte stack, a key and a captured string (UTF-16). */
  tokenizer: 2 * (257 + 64 + 2 * 4096) + 16 * 2 * 4096,
  /** A gap list of 1,000 entries and the counters. */
  coverage: 128 * KIB,
  /** One row's widest case: every column a full inline value, as UTF-16. */
  page: 25 * (2 * INLINE_BYTES + 256),
  output: WRITE_BUFFER_BYTES + 4 * KIB,
} as const;

export class MemoryLedger {
  private readonly slots = new Map<MemorySlot, number>();
  constructor(
    private readonly onChange?: (total: number, slots: ReadonlySet<MemorySlot>) => void,
  ) {}

  /** Replaces what the slot held. */
  set(slot: MemorySlot, bytes: number): void {
    if (bytes === 0) this.slots.delete(slot);
    else this.slots.set(slot, bytes);
    this.onChange?.(this.total, new Set(this.slots.keys()));
  }
  get total(): number {
    let total = 0;
    for (const bytes of this.slots.values()) total += bytes;
    return total;
  }
}

export type CheckpointKind = "admission" | "transcript-end" | "transcript-dropped" | "interval";
export const CHECKPOINT_BYTES: number = 32 * KIB * KIB;

/**
 * The job's collection policy: a full collection at each phase boundary and
 * after every 32 MiB the SQLite driver or zlib allocated, so discarded chunks
 * do not pile up for the length of a job. The tests run this same policy.
 */
export class Checkpoints {
  private since = 0;
  readonly durationsMs: number[] = [];

  constructor(
    private readonly collect: () => void = () => Bun.gc(true),
    private readonly after?: (kind: CheckpointKind) => void,
  ) {}

  run(kind: CheckpointKind): void {
    const started = performance.now();
    this.collect();
    this.durationsMs.push(performance.now() - started);
    this.since = 0;
    this.after?.(kind);
  }

  allocated(bytes: number): void {
    this.since += bytes;
    if (this.since >= CHECKPOINT_BYTES) this.run("interval");
  }
}

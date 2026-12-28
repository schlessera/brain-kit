const KEY = 16;

type BranchesUnknown = "index-limit" | "cycle" | "duplicate-id";

/**
 * Which Pi entries are on the active branch (N1). One preallocated arena
 * holds, for each entry, a 128-bit digest of its id and of its parent's id and
 * the first export record it produced, plus an open-addressing table over the
 * ids. Nothing here grows with the session: past the capacity it stops
 * indexing and membership is unknown, while every record is still exported.
 */
export class PiBranchIndex {
  readonly arena: ArrayBuffer;
  private readonly words: Uint32Array;
  private readonly slots: number;
  private readonly parents: number;
  private readonly seqs: number;
  private readonly table: number;
  private entries = 0;
  private unknown: BranchesUnknown | undefined;

  constructor(readonly capacity: number) {
    this.slots = 2 ** Math.ceil(Math.log2(Math.max(2, capacity * 2)));
    this.arena = new ArrayBuffer(PiBranchIndex.bytes(capacity));
    this.words = new Uint32Array(this.arena);
    this.parents = capacity * 4;
    this.seqs = capacity * 8;
    this.table = capacity * 9;
  }

  static bytes(capacity: number): number {
    return capacity * (KEY + KEY + 4) + 2 ** Math.ceil(Math.log2(Math.max(2, capacity * 2))) * 4;
  }

  get indexedEntries(): number {
    return this.entries;
  }

  /** Adds one entry in stored order. An entry without an id keeps its place but cannot be a parent. */
  add(id: Uint8Array | null, parent: Uint8Array | null, seq: number): void {
    if (this.entries === this.capacity) {
      this.unknown ??= "index-limit";
      return;
    }
    const entry = this.entries++;
    this.words[this.seqs + entry] = seq;
    if (parent) this.store(this.parents + entry * 4, parent);
    if (!id) return;
    this.store(entry * 4, id);
    const slot = this.find(entry * 4);
    if (this.words[this.table + slot] !== 0) this.unknown ??= "duplicate-id";
    else this.words[this.table + slot] = entry + 1;
  }

  /**
   * Walks from the last stored entry to the root. `nextSeq` is the record
   * after the last one. Reports each stored parent the index does not hold.
   */
  finish(
    nextSeq: number,
    onBrokenParent: (seq: number) => void,
  ):
    | { status: "unknown"; reason: BranchesUnknown; indexedEntries: number }
    | { status: "computed"; indexedEntries: number; active: Iterable<[number, number]> } {
    const { entries } = this;
    // Past the capacity a missing parent may simply not be indexed.
    if (this.unknown !== "index-limit")
      for (let entry = 0; entry < entries; entry++) {
        const at = this.parents + entry * 4;
        if (!this.empty(at) && this.words[this.table + this.find(at)] === 0)
          onBrokenParent(this.words[this.seqs + entry]!);
      }
    if (this.unknown) return { status: "unknown", reason: this.unknown, indexedEntries: entries };
    const active = new Uint8Array(Math.ceil(entries / 8));
    let steps = 0;
    for (let next = entries; next > 0;) {
      if (++steps > entries) return { status: "unknown", reason: "cycle", indexedEntries: entries };
      const entry = next - 1;
      active[entry >> 3]! |= 1 << (entry & 7);
      const at = this.parents + entry * 4;
      next = this.empty(at) ? 0 : this.words[this.table + this.find(at)]!;
    }
    return { status: "computed", indexedEntries: entries, active: this.ranges(active, nextSeq) };
  }

  private *ranges(active: Uint8Array, nextSeq: number): Generator<[number, number]> {
    let from = -1;
    for (let entry = 0; entry <= this.entries; entry++) {
      const seq = entry === this.entries ? nextSeq : this.words[this.seqs + entry]!;
      const on = entry < this.entries && (active[entry >> 3]! & (1 << (entry & 7))) !== 0;
      if (on && from < 0) from = seq;
      else if (!on && from >= 0) {
        if (seq > from) yield [from, seq - 1];
        from = -1;
      }
    }
  }

  private store(at: number, digest: Uint8Array): void {
    for (let word = 0; word < 4; word++)
      this.words[at + word] =
        (digest[word * 4]! |
          (digest[word * 4 + 1]! << 8) |
          (digest[word * 4 + 2]! << 16) |
          (digest[word * 4 + 3]! << 24)) >>>
        0;
  }
  private empty(at: number): boolean {
    const { words } = this;
    return (words[at]! | words[at + 1]! | words[at + 2]! | words[at + 3]!) === 0;
  }
  /** The table slot that holds the key at `at`, or the free one where it would go. */
  private find(at: number): number {
    const { words, table } = this;
    let slot = words[at]! & (this.slots - 1);
    for (;;) {
      const entry = words[table + slot]!;
      if (entry === 0) return slot;
      const key = (entry - 1) * 4;
      if (
        words[key] === words[at] &&
        words[key + 1] === words[at + 1] &&
        words[key + 2] === words[at + 2] &&
        words[key + 3] === words[at + 3]
      )
        return slot;
      slot = (slot + 1) & (this.slots - 1);
    }
  }
}

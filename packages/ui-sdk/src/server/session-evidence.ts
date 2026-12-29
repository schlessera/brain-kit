/**
 * One session's retained native transcript, as stored bytes (#2776, epic
 * #1767). The backend owns the layout and hands over a held view of it; the
 * host owns limits, decompression, parsing, exclusions and serialization.
 */

/** The stored formats the host's evidence export reads. */
export type EvidenceStreamKind = "claude-jsonl" | "claude-jsonl-gz" | "pi-jsonl";

/** The largest chunk `EvidenceStream.chunks` yields. */
export const EVIDENCE_CHUNK_BYTES: number = 64 * 1024;

export interface EvidenceStream {
  readonly kind: EvidenceStreamKind;
  /**
   * The admitted view, fixed when the stream opened from the descriptor it
   * holds. Bytes appended later are outside it. The host refuses the export
   * when the stream ends before `storedBytes`.
   */
  readonly admitted: { readonly storedBytes: number; readonly compressed: boolean };
  /** Files the session owns that this stream does not carry, such as subagent transcripts. */
  readonly subordinateFiles?: number;
  /**
   * The stored bytes `[0, storedBytes)` in order, each chunk at most
   * `EVIDENCE_CHUNK_BYTES`. A chunk is valid only until the next one is
   * requested: the reader reuses its buffer. Read once.
   */
  chunks(): AsyncIterable<Uint8Array>;
  /** Releases the descriptor and any hold on the session. Idempotent. */
  close(): Promise<void>;
}

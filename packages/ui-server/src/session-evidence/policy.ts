const MIB = 1024 * 1024;

/** The limits one export job runs under, snapshotted when it is admitted. */
export interface EvidencePolicy {
  /** The logical size of the finished file. */
  readonly outputBytes: number;
  /** Decompressed transcript bytes plus stored Activity bytes. */
  readonly sourceBytes: number;
  /** One stored record: a JSONL line, an Activity row, or an event and its payload. */
  readonly recordBytes: number;
  /** Pi entries whose branch membership can be computed. */
  readonly indexEntries: number;
}

export const DEFAULT_EVIDENCE_POLICY: EvidencePolicy = Object.freeze({
  outputBytes: 128 * MIB,
  sourceBytes: 256 * MIB,
  recordBytes: 16 * MIB,
  indexEntries: 200_000,
});

/** The export file's format version, and the version of its exclusion rules. */
export const EVIDENCE_FORMAT_VERSION = 1;
export const EVIDENCE_EXCLUSIONS_VERSION = 1;

/** Ledger rows, directory entries and rounding, charged for every stored export. */
export const EXPORT_METADATA_BYTES: number = 64 * 1024;

/** What one preparation reserves before it reads anything. */
export const exportReservation = (policy: Pick<EvidencePolicy, "outputBytes">): number =>
  policy.outputBytes + EXPORT_METADATA_BYTES;

import type {
  SessionExportCoverage,
  SessionExportGap,
  SessionExportOmission,
} from "@schlessera/brain-ui-sdk/protocol";
import type { EvidenceWriter } from "./writer.js";

const GAP_LIST = 1_000;

/** Counts of what the export leaves out and why. Never a value, a name or a path from a source. */
export class Coverage {
  private readonly omissions = new Map<SessionExportOmission, { count: number; bytes: number }>();
  private readonly gapKinds = new Map<SessionExportGap, number>();
  private readonly gapList: { kind: SessionExportGap; seq: number }[] = [];
  records = 0;
  storedBytesRead = 0;
  inspectedBytes = 0;
  storedBytes = 0;
  trailingPartial = false;
  subordinateFiles = 0;
  lookupKeys = 0;
  readonly activity = {
    runs: 0,
    prunedRuns: 0,
    events: 0,
    payloadTruncated: 0,
    typeAnomalies: new Map<string, number>(),
  };

  omit(reason: SessionExportOmission, bytes = 0): void {
    const entry = this.omissions.get(reason) ?? { count: 0, bytes: 0 };
    entry.count++;
    entry.bytes += bytes;
    this.omissions.set(reason, entry);
  }

  /** A gap after (or, for a broken parent, at) the export record `seq`. */
  gap(kind: SessionExportGap, seq: number): void {
    this.gapKinds.set(kind, (this.gapKinds.get(kind) ?? 0) + 1);
    if (this.gapList.length < GAP_LIST) this.gapList.push({ kind, seq });
  }

  anomaly(column: string): void {
    this.activity.typeAnomalies.set(column, (this.activity.typeAnomalies.get(column) ?? 0) + 1);
  }

  /** The coverage as the file states it: the same sources always give the same bytes. */
  summary(): SessionExportCoverage {
    const sorted = <K extends string, V>(map: ReadonlyMap<K, V>) =>
      [...map].sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      retained:
        this.omissions.size === 0 &&
        this.gapKinds.size === 0 &&
        !this.trailingPartial &&
        this.subordinateFiles === 0
          ? "all-supported"
          : "partial",
      records: this.records,
      storedBytesRead: this.storedBytesRead,
      inspectedBytes: this.inspectedBytes,
      cutoff: { storedBytes: this.storedBytes },
      trailingPartial: this.trailingPartial,
      concurrentEdits: "not-detected",
      subordinateFiles: this.subordinateFiles,
      omissions: sorted(this.omissions).map(([reason, entry]) => ({ reason, ...entry })),
      gaps: {
        kinds: sorted(this.gapKinds).map(([kind, count]) => ({ kind, count })),
        list: this.gapList,
        listComplete: [...this.gapKinds.values()].reduce((a, b) => a + b, 0) <= GAP_LIST,
      },
      activity: {
        ...this.activity,
        typeAnomalies: sorted(this.activity.typeAnomalies).map(([column, count]) => ({
          column,
          count,
        })),
      },
      lookup: { keys: this.lookupKeys },
    };
  }

  write(out: EvidenceWriter): void {
    out.text(`${JSON.stringify({ type: "coverage", ...this.summary() })}\n`);
  }
}

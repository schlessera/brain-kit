import type { SessionExportOmission } from "@schlessera/brain-ui-sdk/protocol";
import type { Coverage } from "./coverage.js";
import { JsonCopier } from "./json-copier.js";
import type { JsonView, Span } from "./json-view.js";
import type { EvidenceWriter } from "./writer.js";

/** What every record of one transcript entry carries. */
export interface EntryIdentity {
  readonly id: Span;
  readonly parent: Span;
  readonly at: Span;
  /** Facts about the whole entry, already JSON, such as `"sidechain":true`. */
  readonly flags?: string;
}

/** A name from a source that is safe to repeat in an omission: a short plain identifier. */
const plainName = (value: string | undefined): string | undefined =>
  value !== undefined && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;

/**
 * Writes export records. The writer's current record is the only one open,
 * and its members are stored bytes copied from the source or JSON this code
 * built from numbers and fixed names.
 */
export class RecordWriter {
  seq = 0;
  constructor(
    readonly out: EvidenceWriter,
    readonly coverage: Coverage,
  ) {}

  begin(source: "transcript" | "activity", type: string): void {
    this.out.text(`{"seq":${++this.seq},"source":"${source}","type":"${type}"`);
    this.coverage.records++;
  }
  /** A member whose value this code built. */
  member(name: string, json: string): void {
    this.out.text(`,"${name}":${json}`);
  }
  end(): void {
    this.out.text("}\n");
  }
}

export class TranscriptRecordWriter {
  constructor(
    private readonly records: RecordWriter,
    private readonly bytes: Uint8Array,
    private readonly view: JsonView,
  ) {}

  begin(entry: EntryIdentity, type: string): void {
    this.records.begin("transcript", type);
    this.stored("sourceId", entry.id);
    this.stored("parentId", entry.parent);
    this.stored("at", entry.at);
    if (entry.flags) this.records.out.text(`,${entry.flags}`);
  }
  end(): void {
    this.records.end();
  }
  member(name: string, json: string): void {
    this.records.member(name, json);
  }

  /** A stored value under this name: a string byte for byte, anything else with the credential rule. */
  stored(name: string, value: Span): void {
    if (value.start < 0) return;
    this.records.out.text(`,"${name}":`);
    this.copy(value);
  }

  copy(value: Span): void {
    const { out, coverage } = this.records;
    if (this.view.isString(value)) {
      out.bytes(this.bytes, value.start, value.end);
      return;
    }
    new JsonCopier(out, {
      credentials: true,
      onWithheld: (reason, bytes) => coverage.omit(reason as SessionExportOmission, bytes),
    }).push(this.bytes, value.start, value.end);
  }

  text(json: string): void {
    this.records.out.text(json);
  }

  /** Holds an entry's or block's place without its content. */
  omitted(
    entry: EntryIdentity,
    reason: SessionExportOmission,
    detail: { entryType?: string; blockType?: string; bytes?: number } = {},
  ): void {
    this.begin(entry, "omitted");
    this.member("reason", `"${reason}"`);
    for (const name of ["entryType", "blockType"] as const) {
      const value = plainName(detail[name]);
      if (value !== undefined) this.member(name, `"${value}"`);
    }
    if (detail.bytes !== undefined) this.member("bytes", String(detail.bytes));
    this.end();
    this.records.coverage.omit(reason, detail.bytes);
  }
}

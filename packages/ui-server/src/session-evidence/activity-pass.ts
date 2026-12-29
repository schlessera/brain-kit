import type { SettingsPlaces } from "./settings-places.js";
import {
  INLINE_BYTES,
  VALUE_CHUNK_BYTES,
  type ActivityEvidence,
  type EvidenceColumn,
  type EvidenceRow,
} from "../db/evidence-activity.js";
import { SPAN_TOOL_NAME_PREFIX } from "@schlessera/brain-ui-sdk/protocol";
import { moreCareful, PathVerdict, TOOL_NAME, type CallVerdict } from "./config-paths.js";
import type { SessionExportOmission } from "@schlessera/brain-ui-sdk/protocol";
import { JsonCopier, type JsonCopierOptions } from "./json-copier.js";
import { SLOT_BYTES, type MemoryLedger } from "./memory.js";
import { refuse } from "./outcome.js";
import type { PassContext } from "./transcript-pass.js";
import { Base64Encoder, TextEscaper } from "./writer.js";

/** Principal identity is not session evidence, wherever Activity keeps it. */
const PRINCIPAL_KEYS: ReadonlyMap<string, string> = new Map(
  ["principalId", "principal_id", "principalLabel", "principal_label"].map((key) => [
    key,
    "principal",
  ]),
);
/** Events that hold a tool's or a model's free text, which is exported as it is stored. */
const FREE_TEXT = /^(?:tool_output|transcript_.*)$/;
const encoder = new TextEncoder();
type Table = "span" | "rollup" | "event";

/**
 * The session's Activity records: each detailed run's spans in order, each
 * followed by its events, then the runs whose detail was pruned. They are
 * secondary evidence beside the transcript. A row too large to return is read
 * in 1 MiB chunks, never omitted; only a record above the record cap refuses.
 */
export class ActivityPass {
  constructor(
    private readonly context: PassContext,
    private readonly activity: ActivityEvidence,
    private readonly ledger: MemoryLedger,
    private readonly settings: SettingsPlaces,
  ) {}

  async run(sessionId: string): Promise<void> {
    const { activity, context } = this,
      { coverage, records } = context;
    this.ledger.set("act.out", SLOT_BYTES.output);
    for (const kind of ["column", "attribute"] as const)
      for (let first = true; activity.root(sessionId, kind, first); first = false) {
        coverage.activity.runs++;
        for (let span = activity.span(true); span; span = activity.span(false)) {
          await this.span(span);
          await context.pause();
        }
      }
    for (let row = activity.rollup(sessionId, true); row; row = activity.rollup(sessionId, false)) {
      this.admit(row);
      records.begin("activity", "turn_rollup");
      for (const column of row.columns) this.column("rollup", column);
      this.principal(row);
      records.end();
      coverage.activity.prunedRuns++;
      coverage.gap("activity-pruned", records.seq);
      await context.pause();
    }
    this.ledger.set("act.page", 0);
    this.ledger.set("act.chunk", 0);
    this.ledger.set("act.out", 0);
  }

  private async span(row: EvidenceRow): Promise<void> {
    const { activity, context } = this,
      { records } = context;
    this.admit(row);
    const verdict = this.verdict(row);
    records.begin("activity", "activity_span");
    for (const column of row.columns)
      // On a failed call the recorder copies the tool's output into the reason.
      if (column.name === "outcome_reason" && verdict !== "safe" && column.stored !== "null")
        this.withhold("outcomeReason", verdict, column.bytes);
      else this.column("span", column);
    this.principal(row);
    records.end();
    for (let event = activity.event(true); event; event = activity.event(false)) {
      this.event(event, verdict);
      await context.pause();
    }
  }

  /**
   * Whether this span's output may be exported, from its own stored input. A
   * call recorded twice keeps the more careful answer, as in the transcript.
   */
  private verdict(row: EvidenceRow): CallVerdict {
    const name = named(row, "name").value;
    // Too long to read, or not text: it may be a tool's.
    if (typeof name !== "string") return "unverifiable-call";
    if (!name.startsWith(SPAN_TOOL_NAME_PREFIX)) return "safe";
    const tool = name.slice(SPAN_TOOL_NAME_PREFIX.length);
    if (tool.length > TOOL_NAME) return "unverifiable-call";
    let verdict: CallVerdict | undefined;
    for (let first = true; ; first = false) {
      const input = this.activity.toolInput(first);
      if (!input) return verdict ?? new PathVerdict(tool, this.settings).result(false);
      verdict = moreCareful(verdict ?? "safe", this.inputVerdict(tool, input));
    }
  }

  private inputVerdict(tool: string, input: EvidenceRow): CallVerdict {
    const paths = new PathVerdict(tool, this.settings);
    let clipped = false;
    const copier = new JsonCopier(null, {
      nestedKey: "v",
      onTrue: (key, depth) => {
        if (key === "truncated" && depth === 1) clipped = true;
      },
      onString: paths.onString,
      onNestedString: paths.onString,
    });
    let whole = true;
    this.value("event", named(input, "payload"), (bytes) => {
      whole &&= copier.push(bytes);
      return whole;
    });
    // The recorder keeps the first 4 KiB of an input. What it cut off may name
    // another file, so only a credential or settings path is certain from the rest.
    return paths.result(whole && copier.complete && !clipped && !copier.cutNested);
  }

  private event(row: EvidenceRow, verdict: CallVerdict): void {
    const { records, coverage } = this.context;
    this.admit(row, ["event_type", "payload"]);
    const type = named(row, "event_type"),
      payload = named(row, "payload"),
      name = typeof type.value === "string" ? type.value : "";
    records.begin("activity", "activity_event");
    for (const column of row.columns) if (column !== payload) this.column("event", column);
    if (name === "tool_input" || name === "tool_output")
      records.member("dir", name === "tool_input" ? '"input"' : '"output"');
    if (verdict !== "safe" && name !== "tool_input" && payload.stored !== "null")
      this.withhold("payload", verdict, payload.bytes);
    else this.column("event", payload, name);
    records.end();
    coverage.activity.events++;
  }

  private withhold(name: string, reason: SessionExportOmission, bytes: number): void {
    this.context.records.member(name, `{"excluded":"${reason}","bytes":${bytes}}`);
    this.context.coverage.omit(reason, bytes);
  }

  private principal(row: EvidenceRow): void {
    if (row.principal) this.context.coverage.omit("principal");
  }

  /** Charges the record's stored size, and refuses one above the cap before reading any large value. */
  private admit(row: EvidenceRow, counted?: readonly string[]): void {
    const { policy, inspect } = this.context;
    let bytes = 0,
      page = 0,
      largest = row.columns[0]!;
    for (const column of row.columns) {
      if (!counted || counted.includes(column.name)) bytes += column.bytes;
      if (column.bytes > largest.bytes) largest = column;
      page += typeof column.value === "string" ? column.value.length * 2 : 8;
    }
    this.ledger.set("act.page", page + row.columns.length * 256);
    this.context.checkpoints.allocated(page);
    if (bytes > policy.recordBytes)
      refuse("record-too-large", {
        source: "activity",
        column: largest.name,
        limitBytes: policy.recordBytes,
        observedBytes: bytes,
      });
    inspect(bytes);
  }

  /** One column under its export name. A stored type that is not the declared one is said, never coerced. */
  private column(table: Table, column: EvidenceColumn, eventType?: string): void {
    const { out } = this.context.records;
    if (column.stored === "null") return;
    out.text(`,"${exportName(column.name)}":`);
    const { stored, value } = column;
    const number = stored === "integer" || stored === "real";
    const json = stored === "real" && !Number.isFinite(value) ? `"${value}"` : String(value);
    if (stored === column.declared && (!number || !json.startsWith('"'))) {
      if (number) out.text(json);
      else if (column.name === "payload" || column.name === "attrs")
        this.json(table, column, eventType);
      else this.text(table, column);
      return;
    }
    this.context.coverage.anomaly(column.name);
    out.text(`{"storedAs":"${stored}","value":`);
    if (number) out.text(json);
    else if (stored === "text") this.text(table, column);
    else this.base64(table, column);
    out.text("}");
  }

  private text(table: Table, column: EvidenceColumn): void {
    const { out } = this.context.records,
      mark = out.length,
      escaper = new TextEscaper(out);
    out.text('"');
    if (this.value(table, column, (bytes) => escaper.push(bytes)) && escaper.finish()) {
      out.text('"');
      return;
    }
    // Stored as text but not UTF-8: the bytes themselves are the evidence.
    out.rewind(mark);
    out.text('{"storedAs":"text","encoding":"base64","value":');
    this.base64(table, column);
    out.text("}");
  }

  private base64(table: Table, column: EvidenceColumn): void {
    const { out } = this.context.records,
      encoder = new Base64Encoder(out);
    out.text('"');
    this.value(table, column, (bytes) => {
      encoder.push(bytes);
      return true;
    });
    encoder.finish();
    out.text('"');
  }

  /** Stored JSON, copied under the exclusion rules. JSON they cannot be applied to is withheld. */
  private json(table: Table, column: EvidenceColumn, eventType = ""): void {
    const { out } = this.context.records,
      { coverage } = this.context,
      mark = out.length;
    const withheld: [SessionExportOmission, number][] = [];
    const truncated = { seen: false };
    const options: JsonCopierOptions = {
      credentials: true,
      withheldKeys: PRINCIPAL_KEYS,
      onWithheld: (reason, bytes) => withheld.push([reason as SessionExportOmission, bytes]),
      onTrue: (key, depth) => {
        if (key === "truncated" && depth === 1) truncated.seen = true;
      },
      ...(FREE_TEXT.test(eventType) ? {} : { nestedKey: "v" }),
    };
    const copier = new JsonCopier(out, options);
    if (this.value(table, column, (bytes) => copier.push(bytes)) && copier.complete) {
      for (const [reason, bytes] of withheld) coverage.omit(reason, bytes);
      if (truncated.seen) coverage.activity.payloadTruncated++;
      return;
    }
    out.rewind(mark);
    out.text(`{"excluded":"unsupported","bytes":${column.bytes}}`);
    coverage.omit("unsupported", column.bytes);
  }

  /** Hands over a column's stored bytes in order. False: `take` stopped early. */
  private value(
    table: Table,
    column: EvidenceColumn,
    take: (bytes: Uint8Array) => boolean,
  ): boolean {
    const { ledger, context } = this;
    if (column.bytes <= INLINE_BYTES)
      return take(
        typeof column.value === "string" && isWellFormed(column)
          ? encoder.encode(column.value)
          : column.value instanceof Uint8Array
            ? column.value
            : this.activity.chunk(table, column.name, 0),
      );
    for (let at = 0; at < column.bytes;) {
      const chunk = this.activity.chunk(table, column.name, at);
      ledger.set("act.chunk", chunk.length);
      context.checkpoints.allocated(chunk.length);
      at += chunk.length;
      if (chunk.length !== Math.min(VALUE_CHUNK_BYTES, column.bytes - at + chunk.length))
        refuse("activity-changed", { source: "activity", column: column.name, retry: true });
      if (!take(chunk)) return false;
    }
    return true;
  }
}

/** The driver replaces bytes that are not UTF-8, so such text is read again as bytes. */
const isWellFormed = (column: EvidenceColumn) =>
  !(column.value as string).includes("\ufffd") &&
  Buffer.byteLength(column.value as string) === column.bytes;

const named = (row: EvidenceRow, name: string): EvidenceColumn =>
  row.columns.find((column) => column.name === name)!;
const exportName = (column: string): string =>
  column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

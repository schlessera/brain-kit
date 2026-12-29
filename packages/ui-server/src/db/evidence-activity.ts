import type { Database } from "bun:sqlite";
import { openSqlite } from "./open.js";
import { attachWorkspace, type EvidenceWorkspace } from "./evidence-workspace.js";

/** What the app's own SQLite answered about measuring a value before returning it (N9). */
export type SqliteCapability = {
  readonly version: string | null;
  readonly sourceId: string | null;
} & (
  | { readonly octetLength: "supported" }
  | {
      readonly octetLength: "unsupported" | "unknown";
      readonly reason: "sqlite-version" | "probe-mismatch" | "probe-error";
      readonly retry: boolean;
    }
);

const PROBE = `SELECT sqlite_version() AS v, sqlite_source_id() AS src,
  octet_length(x'00') AS a, octet_length('é') AS b, typeof(octet_length(1)) AS t`;
const VERSION = "SELECT sqlite_version() AS v, sqlite_source_id() AS src";
const TRANSIENT = /^SQLITE_(?:BUSY|LOCKED|NOMEM|INTERRUPT)/;

/**
 * Asks the connection it is given, because only that connection shows which
 * library this process loaded. Reports what it saw and nothing it inferred: an
 * old version is named only when the function is missing and the version says so.
 */
export function probeSqlite(db: Pick<Database, "query">): SqliteCapability {
  try {
    const row = db.query(PROBE).get() as Record<"v" | "src" | "a" | "b" | "t", unknown>;
    const seen = { version: text(row.v), sourceId: text(row.src) };
    return Number(row.a) === 1 && Number(row.b) === 2 && row.t === "integer"
      ? { ...seen, octetLength: "supported" }
      : { ...seen, octetLength: "unsupported", reason: "probe-mismatch", retry: false };
  } catch (error) {
    let seen: { version: string | null; sourceId: string | null } = {
      version: null,
      sourceId: null,
    };
    try {
      const row = db.query(VERSION).get() as { v: unknown; src: unknown };
      seen = { version: text(row.v), sourceId: text(row.src) };
    } catch {
      // The version stays unknown, and is reported as that.
    }
    const missing =
      error instanceof Error && error.message.includes("no such function: octet_length");
    if (missing && seen.version !== null && olderThan343(seen.version))
      return { ...seen, octetLength: "unsupported", reason: "sqlite-version", retry: false };
    const code = String((error as { code?: unknown }).code ?? "");
    return { ...seen, octetLength: "unknown", reason: "probe-error", retry: TRANSIENT.test(code) };
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : null);
function olderThan343(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return major !== undefined && minor !== undefined && (major < 3 || (major === 3 && minor < 43));
}

/** Opens without creating, waits like every UI connection, and keeps 64-bit integers exact. */
function openActivity(dbPath: string): Database {
  const db = openSqlite(dbPath, {
    ...(dbPath === ":memory:" ? { create: true } : { readwrite: true }),
    safeIntegers: true,
  });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA cache_size = -2048");
  return db;
}

export const VALUE_CHUNK_BYTES: number = 1024 * 1024;
/** The largest value a row carries itself; a larger one is read in chunks. */
export const INLINE_BYTES = 4096;

export type StoredValue = string | bigint | number | Uint8Array | null;
type StorageClass = "null" | "integer" | "real" | "text" | "blob";
/** One column of the current row. `value` is null when its `bytes` are above `INLINE_BYTES`. */
export interface EvidenceColumn {
  readonly name: string;
  readonly declared: "text" | "integer" | "real";
  readonly stored: StorageClass;
  readonly bytes: number;
  readonly value: StoredValue;
}
export interface EvidenceRow {
  readonly columns: readonly EvidenceColumn[];
  /** Whether a principal column held a value, which is withheld. */
  readonly principal: boolean;
}

/** What each statement returned, for the tests that prove what the driver materializes. */
export interface ActivityObserver {
  /** `step` before a statement runs and `reset` once it has been reset. */
  statement?(phase: "step" | "reset", sql: string): void;
  value?(value: StoredValue): void;
}

const declare = (type: EvidenceColumn["declared"], names: string) =>
  names.split(" ").map((name) => ({ name, type }));
const SPAN_COLUMNS = [
  ...declare("text", "span_id run_id parent_span_id name kind origin job_name"),
  ...declare("integer", "started_at wait_until ended_at last_heartbeat_at"),
  ...declare("text", "outcome outcome_reason model writer"),
  ...declare("integer", "input_tokens output_tokens cache_read_tokens cache_creation_tokens"),
  ...declare("real", "cost_usd"),
  ...declare("text", "attrs"),
];
const ROLLUP_COLUMNS = [
  ...declare("text", "run_id origin name job_name"),
  ...declare("integer", "started_at ended_at"),
  ...declare("text", "outcome"),
  ...declare("integer", "duration_ms span_count"),
  ...declare("integer", "input_tokens output_tokens cache_read_tokens cache_creation_tokens"),
  ...declare("real", "cost_usd effective_cost_usd"),
  ...declare("text", "billing_mode"),
  ...declare("integer", "pricing_estimate"),
  ...declare("text", "failure_reason"),
];
const EVENT_COLUMNS = [
  ...declare("integer", "event_index ts"),
  ...declare("text", "event_type payload"),
];
export const EVIDENCE_COLUMNS = {
  span: SPAN_COLUMNS,
  rollup: ROLLUP_COLUMNS,
  event: EVENT_COLUMNS,
};

/** A column guarded by type and size, so the driver never receives an unbounded value. */
const guarded = (columns: typeof SPAN_COLUMNS) =>
  columns
    .map(
      ({ name }) =>
        `CASE WHEN typeof(${name}) IN ('integer','real','null') OR octet_length(${name}) <= ${INLINE_BYTES} THEN ${name} END AS ${name},
  typeof(${name}) AS ${name}_t, octet_length(${name}) AS ${name}_n`,
    )
    .join(",\n  ");

const cursor = (key: string) => `(SELECT t, s FROM job.cursor WHERE k = '${key}')`;
const cursorKey = (key: string) => `(SELECT s FROM job.cursor WHERE k = '${key}')`;

/** This session's roots; an older root may name its session only in its attributes. */
const ROOTS = {
  column: `r.session_id = ?1 AND r.parent_span_id IS NULL`,
  attribute: `r.session_id IS NULL AND r.parent_span_id IS NULL AND json_valid(r.attrs)
    AND json_extract(r.attrs, '$."session.id"') = ?1`,
};
const nextRoot = (kind: keyof typeof ROOTS, first: boolean) => `
INSERT OR REPLACE INTO job.cursor(k, t, s)
SELECT 'root', r.started_at, r.span_id FROM main.activity_spans r
 WHERE ${ROOTS[kind]}${first ? "" : ` AND (r.started_at, r.span_id) > ${cursor("root")}`}
   AND NOT EXISTS (SELECT 1 FROM main.activity_spans p WHERE p.run_id = r.run_id
     AND p.parent_span_id IS NULL AND p.session_id IS r.session_id AND (p.started_at, p.span_id) < (r.started_at, r.span_id))
 ORDER BY r.started_at, r.span_id LIMIT 1`;
const RUN_OF_ROOT = `INSERT OR REPLACE INTO job.cursor(k, t, s)
SELECT 'run', NULL, run_id FROM main.activity_spans WHERE span_id = ${cursorKey("root")}`;
const nextSpan = (first: boolean) => `
INSERT OR REPLACE INTO job.cursor(k, t, s)
SELECT 'span', started_at, span_id FROM main.activity_spans
 WHERE run_id = ${cursorKey("run")}${first ? "" : ` AND (started_at, span_id) > ${cursor("span")}`}
 ORDER BY started_at, span_id LIMIT 1`;
const nextRollup = (first: boolean) => `
INSERT OR REPLACE INTO job.cursor(k, t, s)
SELECT 'rollup', started_at, run_id FROM main.activity_run_rollups
 WHERE session_id = ?1 AND detail_pruned = 1${first ? "" : ` AND (started_at, run_id) > ${cursor("rollup")}`}
 ORDER BY started_at, run_id LIMIT 1`;

const nextEvent = (first: boolean, only = "") => `
INSERT OR REPLACE INTO job.cursor(k, t, s)
SELECT 'event', NULL, event_index FROM main.activity_events
 WHERE span_id = ${cursorKey("span")}${only}${first ? "" : ` AND event_index > ${cursorKey("event")}`}
 ORDER BY event_index LIMIT 1`;
const nextToolInput = (first: boolean) => nextEvent(first, " AND event_type = 'tool_input'");

/** The size of the key the next cursor write copies, so its room is granted first. */
const keyBytes = (insert: string) =>
  insert
    .replace(/INSERT OR REPLACE INTO job\.cursor\(k, t, s\)\s+/, "")
    .replace(
      /SELECT '\w+', (\S+), (\S+)/,
      "SELECT coalesce(octet_length($1), 0) + coalesce(octet_length($2), 0) AS n",
    );

const WHERE = {
  span: `main.activity_spans WHERE span_id = ${cursorKey("span")}`,
  rollup: `main.activity_run_rollups WHERE run_id = ${cursorKey("rollup")}`,
  event: `main.activity_events WHERE span_id = ${cursorKey("span")} AND event_index = ${cursorKey("event")}`,
};
const SPAN_ROW = `SELECT ${guarded(SPAN_COLUMNS)}, principal_id IS NOT NULL AS principal FROM ${WHERE.span}`;
const ROLLUP_ROW = `SELECT ${guarded(ROLLUP_COLUMNS)},
  coalesce(principal_id, principal_label, principal_kind) IS NOT NULL AS principal FROM ${WHERE.rollup}`;
const EVENT_ROW = `SELECT ${guarded(EVENT_COLUMNS)}, 0 AS principal FROM ${WHERE.event}`;
const chunkSql = (table: keyof typeof WHERE, column: string) =>
  `SELECT substr(CAST(${column} AS BLOB), ?1, ${VALUE_CHUNK_BYTES}) AS b FROM ${WHERE[table]}`;

/** Every statement the pass can run, for the query-plan proof. */
export const EVIDENCE_STATEMENTS: Readonly<Record<string, string>> = {
  rootFirst: nextRoot("column", true),
  rootNext: nextRoot("column", false),
  rootAttributeFirst: nextRoot("attribute", true),
  rootAttributeNext: nextRoot("attribute", false),
  run: RUN_OF_ROOT,
  spanFirst: nextSpan(true),
  spanNext: nextSpan(false),
  rollupFirst: nextRollup(true),
  rollupNext: nextRollup(false),
  spanRow: SPAN_ROW,
  rollupRow: ROLLUP_ROW,
  eventFirst: nextEvent(true),
  eventNext: nextEvent(false),
  eventRow: EVENT_ROW,
  toolInputFirst: nextToolInput(true),
  toolInputNext: nextToolInput(false),
  spanChunk: chunkSql("span", "attrs"),
  rollupChunk: chunkSql("rollup", "name"),
  eventChunk: chunkSql("event", "payload"),
};

/**
 * One session's Activity rows, read one at a time from one WAL snapshot of
 * the app's own database (rev 5). The paging position never leaves SQLite: it
 * is copied inside the engine into the attached job file, so a row whose key
 * is too large to return cannot hide the rows after it. Every statement is
 * stepped once and reset before the next one starts.
 */
export class ActivityEvidence {
  private readonly db: Database;
  private growth: { ensure(bytes: number): void; readonly bytes: number } | undefined;
  private stepping = false;

  constructor(
    dbPath: string,
    private readonly observer: ActivityObserver = {},
  ) {
    this.db = openActivity(dbPath);
  }

  probe(): SqliteCapability {
    return probeSqlite(this.db);
  }

  /** Attaches the workspace and fixes the snapshot. False: the database is not in WAL mode. */
  open(workspace: EvidenceWorkspace, grantedBefore: number): boolean {
    const { journal_mode: mode } = this.db.query("PRAGMA main.journal_mode").get() as {
      journal_mode: string;
    };
    if (mode !== "wal") return false;
    this.growth = attachWorkspace(this.db, workspace, grantedBefore);
    this.db.exec("BEGIN DEFERRED");
    // The first read of `main` is what fixes the snapshot.
    this.db.query("SELECT count(*) FROM main.sqlite_schema").get();
    return true;
  }

  get grantedBytes(): number {
    return this.growth?.bytes ?? 0;
  }

  /** Moves to the next root of the session and to its run. False: there is none. */
  root(sessionId: string, kind: keyof typeof ROOTS, first: boolean): boolean {
    if (!this.move(nextRoot(kind, first), sessionId)) return false;
    return this.move(RUN_OF_ROOT);
  }
  span(first: boolean): EvidenceRow | null {
    return this.move(nextSpan(first)) ? this.row(SPAN_ROW, SPAN_COLUMNS) : null;
  }
  rollup(sessionId: string, first: boolean): EvidenceRow | null {
    return this.move(nextRollup(first), sessionId) ? this.row(ROLLUP_ROW, ROLLUP_COLUMNS) : null;
  }
  /** The current span's first or next event. */
  event(first: boolean): EvidenceRow | null {
    return this.move(nextEvent(first)) ? this.row(EVENT_ROW, EVENT_COLUMNS) : null;
  }
  /** The current span's first or next stored tool input, as the current event. */
  toolInput(first: boolean): EvidenceRow | null {
    return this.move(nextToolInput(first)) ? this.row(EVENT_ROW, EVENT_COLUMNS) : null;
  }

  /** Bytes `[at, at + VALUE_CHUNK_BYTES)` of a column of the current span, rollup or event. */
  chunk(table: keyof typeof WHERE, column: string, at: number): Uint8Array {
    const row = this.get(chunkSql(table, column), at + 1) as { b: Uint8Array | null } | null;
    const bytes = row?.b ?? new Uint8Array(0);
    this.observer.value?.(bytes);
    return bytes;
  }

  close(): void {
    this.db.close();
  }

  private move(sql: string, ...values: string[]): boolean {
    const size = this.get(keyBytes(sql), ...values) as { n: bigint } | null;
    if (!size) return false;
    this.growth!.ensure(Number(size.n));
    this.run(sql, ...values);
    return true;
  }

  private row(sql: string, columns: typeof SPAN_COLUMNS): EvidenceRow | null {
    const row = this.get(sql) as Record<string, StoredValue> | null;
    if (!row) return null;
    return {
      principal: Number(row.principal) === 1,
      columns: columns.map(({ name, type }) => {
        const value = row[name] ?? null,
          stored = row[`${name}_t`] as StorageClass;
        this.observer.value?.(value);
        return {
          name,
          declared: type,
          stored,
          value,
          bytes:
            stored === "text" || stored === "blob"
              ? Number(row[`${name}_n`])
              : stored === "null"
                ? 0
                : 8,
        };
      }),
    };
  }

  private get(sql: string, ...values: (string | number)[]): unknown {
    return this.stepped(sql, () => this.db.query(sql).get(...values));
  }
  private run(sql: string, ...values: string[]): void {
    this.stepped(sql, () => this.db.query(sql).run(...values));
  }
  private stepped<T>(sql: string, step: () => T): T {
    if (this.stepping) throw new Error("activity evidence statements must not interleave");
    this.stepping = true;
    this.observer.statement?.("step", sql);
    try {
      return step();
    } finally {
      this.stepping = false;
      this.observer.statement?.("reset", sql);
    }
  }
}

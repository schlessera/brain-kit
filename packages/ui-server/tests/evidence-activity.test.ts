import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  ActivityEvidence,
  EVIDENCE_COLUMNS,
  EVIDENCE_STATEMENTS,
  INLINE_BYTES,
  probeSqlite,
  VALUE_CHUNK_BYTES,
  type SqliteCapability,
  type StoredValue,
} from "../src/db/evidence-activity.js";
import { createActivityStore } from "../src/activity/store.js";
import { DEFAULT_EVIDENCE_POLICY } from "../src/session-evidence/policy.js";
import {
  claudeLine,
  EVIDENCE_SESSION,
  EvidenceHost,
  evidenceStream,
  lines,
  MemorySink,
  type EvidenceRun,
} from "./helpers/evidence-fixture.js";

const SOURCE = lines([claudeLine("user", "u1", null, 0, "Which ships can sail?")]);
/** The largest value the driver may return, stated here rather than read from the code. */
const MIB = 1024 * 1024;
const RECORD = DEFAULT_EVIDENCE_POLICY.recordBytes;
let host: EvidenceHost;
beforeEach(() => {
  host = new EvidenceHost();
});
afterEach(() => host.close());

const spans = (run: EvidenceRun) => run.records.filter((record) => record.type === "activity_span");
const events = (run: EvidenceRun) =>
  run.records.filter((record) => record.type === "activity_event");
const sizeOf = (value: StoredValue) =>
  typeof value === "string"
    ? Buffer.byteLength(value)
    : value instanceof Uint8Array
      ? value.length
      : 8;

/** Records every value the driver returned and whether two statements were ever stepped at once. */
function observed() {
  const seen = { largest: 0, statements: [] as string[], interleaved: false };
  let open = 0;
  return {
    seen,
    activity: {
      value: (value: StoredValue) => (seen.largest = Math.max(seen.largest, sizeOf(value))),
      statement: (phase: "step" | "reset", sql: string) => {
        open += phase === "step" ? 1 : -1;
        if (open > 1) seen.interleaved = true;
        if (phase === "step") seen.statements.push(sql);
      },
    },
  };
}

describe("paging", () => {
  test("every root, span and event is exported in order past a page and past an oversize key", async () => {
    const long = `run-129-${"λ".repeat(2_600_000)}`;
    host.db.exec("BEGIN");
    for (let index = 0; index < 300; index++) {
      const run = `run-${String(index).padStart(3, "0")}`;
      // Three roots share each start, so the key alone decides which comes next.
      host.root(run, {
        started_at: 1000 + Math.floor(index / 3),
        ...(index === 129 ? { span_id: long } : {}),
      });
      host.root(`other-${index}`, { started_at: 1000 + index, session_id: "another" });
    }
    for (let index = 0; index < 140; index++) {
      host.span({
        span_id: `t-${String(index).padStart(3, "0")}`,
        run_id: "run-007",
        parent_span_id: "x",
        started_at: 5000,
      });
      host.event({ span_id: "t-003", event_index: index * 2, payload: `{"v":"${index}"}` });
    }
    host.db.exec("COMMIT");
    const watch = observed();
    const run = await host.prepare(SOURCE, { instruments: watch });
    const roots = spans(run).filter((span) => span.kind === "turn");
    expect(roots.map((span) => span.runId)).toEqual(
      Array.from({ length: 300 }, (_, index) => `run-${String(index).padStart(3, "0")}`),
    );
    expect(roots[129]!.spanId === long).toBe(true);
    expect(spans(run).filter((span) => span.kind === "tool")).toHaveLength(140);
    expect(events(run).map((event) => event.eventIndex)).toEqual(
      Array.from({ length: 140 }, (_, index) => index * 2),
    );
    expect(run.prepared.coverage.activity.runs).toBe(300);
    expect(watch.seen.largest).toBe(MIB);
    expect(watch.seen.interleaved).toBe(false);
  }, 60_000);

  test("the key's disk room is charged, and a workspace that cannot hold it refuses", async () => {
    host.root("run-1", { span_id: "k".repeat(6 * 1024 * 1024) });
    const run = await host.prepare(SOURCE);
    expect(run.prepared.workspaceBytes).toBeGreaterThanOrEqual(6 * 1024 * 1024);
    expect(run.prepared.workspaceBytes).toBe(host.granted);
    host.granted = 0;
    host.capacity = 4 * 1024 * 1024;
    expect(await host.refusal(SOURCE)).toEqual({ code: "artifact-capacity", retry: true });
  });

  test("a root that names its session only in its attributes is included, and a run is exported once", async () => {
    host.root("run-old", {
      session_id: null,
      attrs: JSON.stringify({ "session.id": EVIDENCE_SESSION }),
    });
    host.root("run-bad", { session_id: null, attrs: "{not json" });
    host.root("run-1");
    host.root("run-1", { span_id: "run-1-again" });
    const run = await host.prepare(SOURCE);
    expect(spans(run).map((span) => span.spanId)).toEqual([
      "run-1-again",
      "run-1-root",
      "run-old-root",
    ]);
    expect(run.prepared.coverage.activity.runs).toBe(2);
  });

  test("each statement seeks an index and sorts nothing", () => {
    const db = new Database(host.dbPath);
    db.exec(
      "ATTACH ':memory:' AS job; CREATE TABLE job.cursor(k TEXT PRIMARY KEY, t, s) WITHOUT ROWID",
    );
    const plans = Object.entries(EVIDENCE_STATEMENTS).map(([name, sql]) => {
      const steps = db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      return [
        name,
        steps.map((step) => step.detail).filter((step) => /SCAN|TEMP B-TREE/.test(step)),
      ];
    });
    db.close();
    expect(plans).toEqual(Object.keys(EVIDENCE_STATEMENTS).map((name) => [name, []]));
  });

  test("one snapshot: rows added and pruned meanwhile change nothing, and writers are not blocked", async () => {
    for (let index = 0; index < 20; index++)
      host.root(`run-${index}`, { started_at: 1000 + index });
    const before = await host.prepare(SOURCE);
    let writes = 0;
    const during = await host.prepare(SOURCE, {
      instruments: {
        activity: {
          statement: (phase, sql) => {
            // Between two of the job's statements, once its snapshot is fixed.
            if (phase !== "reset" || !sql.includes("activity_spans") || writes >= 10) return;
            writes++;
            host.root(`run-new-${writes}`, { started_at: 2000 });
            host.db.query("DELETE FROM activity_spans WHERE run_id = ?").run(`run-${10 + writes}`);
          },
        },
      },
    });
    expect(writes).toBe(10);
    expect(during.text).toBe(before.text);
    expect((await host.prepare(SOURCE)).text).not.toBe(before.text);
  });
});

describe("stored types", () => {
  test("a value of another type is admitted by size, said to be what it is, and never coerced", async () => {
    const text = `eight ${"ships ".repeat(1_400_000)}`;
    host.root("run-1", {
      input_tokens: text,
      cost_usd: new Uint8Array([0, 255]),
      started_at: "later",
    });
    host.root("run-2", { model: 12n as never, output_tokens: 9_007_199_254_740_993n as never });
    const watch = observed();
    const run = await host.prepare(SOURCE, { instruments: watch });
    const [second, first] = spans(run);
    expect(first!.runId).toBe("run-1");
    expect((first!.inputTokens as { value: string }).value === text).toBe(true);
    expect(first).toMatchObject({
      inputTokens: { storedAs: "text" },
      costUsd: { storedAs: "blob", value: "AP8=" },
      startedAt: { storedAs: "text", value: "later" },
    });
    // A text column converts a number to text; a 64-bit count stays exact.
    expect(second!.model).toBe("12");
    expect(run.text).toContain(`"outputTokens":9007199254740993`);
    expect(run.prepared.coverage.activity.typeAnomalies).toEqual([
      { column: "cost_usd", count: 1 },
      { column: "input_tokens", count: 1 },
      { column: "started_at", count: 1 },
    ]);
    expect(watch.seen.largest).toBe(MIB);
    expect((await host.prepare(SOURCE)).text === run.text).toBe(true);
  });

  test("text that is not UTF-8 is kept as its bytes", async () => {
    host.root();
    host.db.exec("UPDATE activity_spans SET outcome_reason = CAST(x'6f6bff' AS TEXT)");
    expect(spans(await host.prepare(SOURCE))[0]!.outcomeReason).toEqual({
      storedAs: "text",
      encoding: "base64",
      value: "b2v/",
    });
  });

  test("a payload that is not JSON is withheld, because no rule can be applied to it", async () => {
    host.root();
    host.event({ span_id: "run-1-root", payload: `{"token":"olive-tree-bed` });
    const run = await host.prepare(SOURCE);
    expect(events(run)[0]!.payload).toEqual({ excluded: "unsupported", bytes: 24 });
    expect(run.text).not.toContain("olive");
  });

  test("only the guarded columns are read, and they are every column but the withheld ones", () => {
    const columns = (table: string) =>
      (host.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (row) => row.name,
      );
    const read = (key: keyof typeof EVIDENCE_COLUMNS) =>
      EVIDENCE_COLUMNS[key].map((column) => column.name);
    // A new Activity column must be exported or withheld by decision, not by accident.
    const left = (table: string, key: keyof typeof EVIDENCE_COLUMNS) =>
      columns(table)
        .filter((name) => !read(key).includes(name))
        .sort();
    expect(left("activity_spans", "span")).toEqual(["principal_id", "session_id"]);
    expect(left("activity_run_rollups", "rollup")).toEqual([
      "detail_pruned",
      "principal_id",
      "principal_kind",
      "principal_label",
      "session_id",
    ]);
    expect(left("activity_events", "event")).toEqual(["span_id"]);
  });
});

describe("a read whose stored input was cut off", () => {
  const FLEET = Array.from({ length: 18 }, (_, at) => `ships/${at}-${"oar".repeat(80)}.md`);
  const OUTPUT = "HARBOUR_TOKEN=olive-tree-bed";
  /** One failed read as the recorder stores it, clipped by the store's own rule. */
  function read(id: string, tool: string, input: unknown, clip = 4096): void {
    host.span({
      span_id: id,
      run_id: "run-1",
      parent_span_id: "run-1-root",
      name: `execute_tool ${tool}`,
      outcome: "error",
      outcome_reason: OUTPUT,
    });
    const store = createActivityStore(host.db);
    store.appendEvent(id, "tool_input", JSON.stringify(input), undefined, clip);
    store.appendEvent(id, "tool_output", OUTPUT, undefined, 4096);
  }
  /** The span's reason and its output event, which follow each other in the file. */
  const exported = (run: EvidenceRun, id: string) => {
    const at = run.records.findIndex((record) => record.spanId === id);
    const output = run.records.slice(at).find((record) => record.dir === "output");
    return [run.records[at]!.outcomeReason, output!.payload];
  };
  const withheld = (excluded: string) => [
    { excluded, bytes: OUTPUT.length },
    { excluded, bytes: JSON.stringify({ v: OUTPUT }).length },
  ];

  test("its output is withheld, because the part that is missing may name a settings file", async () => {
    host.root();
    const many = { paths: [...FLEET, "brain.config.yaml"] };
    expect(JSON.stringify(many).length).toBeGreaterThan(4096);
    read("many", "mcp__brain__brain_read_many", many);
    read("requests", "brain_read_many", { requests: many.paths.map((path) => ({ path })) });
    // A path before the cut does not settle what comes after it.
    read("one", "Read", { file_path: "ships/fleet.md", note: "o".repeat(5000), path: ".env" });
    // Cut where a path ends, and inside the settings path itself.
    const text = JSON.stringify(many);
    read("between", "brain_read_many", many, text.indexOf(',"brain.config'));
    read("inside", "brain_read_many", many, text.indexOf(".config.yaml"));
    // What came before the cut can still name one for certain.
    read("early", "brain_read_many", { paths: ["brain.config.yaml", ...FLEET] });
    read("whole", "brain_read_many", { paths: FLEET.slice(0, 3) });
    const run = await host.prepare(SOURCE);
    for (const id of ["many", "requests", "one", "between", "inside"])
      expect([id, ...exported(run, id)]).toEqual([id, ...withheld("unverifiable-call")]);
    expect(exported(run, "early")).toEqual(withheld("config-path"));
    expect(exported(run, "whole")).toEqual([OUTPUT, { v: OUTPUT }]);
  });

  test("a call recorded twice keeps the more careful answer, in either order", async () => {
    host.root();
    const store = createActivityStore(host.db);
    const [fleet, env] = ["ships/fleet.md", "ships/.env"].map((file_path) => ({ file_path }));
    for (const [id, first, second] of [
      ["later", fleet, env],
      ["earlier", env, fleet],
      ["same", fleet, fleet],
    ] as const) {
      read(id, "Read", first);
      store.appendEvent(id, "tool_input", JSON.stringify(second), undefined, 4096);
    }
    const run = await host.prepare(SOURCE);
    expect(exported(run, "later")).toEqual(withheld("config-path"));
    expect(exported(run, "earlier")).toEqual(withheld("config-path"));
    expect(exported(run, "same")).toEqual([OUTPUT, { v: OUTPUT }]);
  });

  test("the mark and the broken text each show the cut on their own", async () => {
    host.root();
    const whole = JSON.stringify({ file_path: "ships/fleet.md" });
    for (const [id, payload] of [
      ["mark", { v: whole, truncated: true }],
      ["text", { v: whole.slice(0, -1) }],
      ["broken", { v: `${whole}}` }],
      // A tool's own argument of that name is not the recorder's mark.
      ["argument", { v: JSON.stringify({ file_path: "ships/fleet.md", truncated: true }) }],
    ] as const) {
      read(id, "Read", {});
      host.db
        .query("UPDATE activity_events SET payload = ? WHERE span_id = ? AND event_type = ?")
        .run(JSON.stringify(payload), id, "tool_input");
    }
    const run = await host.prepare(SOURCE);
    for (const id of ["mark", "text", "broken"])
      expect([id, ...exported(run, id)]).toEqual([id, ...withheld("unverifiable-call")]);
    expect(exported(run, "argument")).toEqual([OUTPUT, { v: OUTPUT }]);
    expect(run.prepared.coverage.activity.payloadTruncated).toBe(1);
  });
});

describe("record size", () => {
  const payload = (bytes: number, fill = "x") => {
    const empty = JSON.stringify({ v: "" }).length;
    return `{"v":"${fill.repeat(Math.floor((bytes - empty) / Buffer.byteLength(fill))).padEnd(0)}"}`;
  };
  const event = (bytes: number) => {
    host.root();
    host.event({
      span_id: "run-1-root",
      event_type: "tool_output",
      payload: payload(bytes - "tool_output".length),
    });
  };

  test("every size up to the cap is exported whole, in chunks", async () => {
    for (const bytes of [INLINE_BYTES, INLINE_BYTES + 1, 65_537, MIB, RECORD - 1, RECORD]) {
      host.db.exec("DELETE FROM activity_spans; DELETE FROM activity_events");
      event(bytes);
      const stored = (
        host.db.query("SELECT payload FROM activity_events").get() as { payload: string }
      ).payload;
      const watch = observed();
      const run = await host.prepare(SOURCE, { instruments: watch });
      expect([bytes, JSON.stringify(events(run)[0]!.payload) === stored]).toEqual([bytes, true]);
      expect(watch.seen.largest).toBeLessThanOrEqual(MIB);
    }
  }, 60_000);

  test("one byte above it refuses before the value is read", async () => {
    event(RECORD + 1);
    const watch = observed();
    expect(await host.refusal(SOURCE, { instruments: watch })).toEqual({
      code: "record-too-large",
      retry: false,
      source: "activity",
      column: "payload",
      limitBytes: RECORD,
      observedBytes: RECORD + 1,
    });
    expect(watch.seen.statements.some((sql) => sql.includes("substr("))).toBe(false);
  });

  test("the columns of one span count together", async () => {
    const third = "x".repeat(6 * 1024 * 1024);
    host.root("run-1", { outcome_reason: third, model: third, job_name: third });
    expect(await host.refusal(SOURCE)).toMatchObject({
      code: "record-too-large",
      source: "activity",
    });
  });

  test("the cap counts stored bytes: text that expands on the way out meets the output cap instead", async () => {
    host.root("run-1", { outcome_reason: "\u0001".repeat(2_000_000) });
    const run = await host.prepare(SOURCE);
    expect((spans(run)[0]!.outcomeReason as string).length).toBe(2_000_000);
    expect(run.prepared.bytes).toBeGreaterThan(12_000_000);
    const sink = new MemorySink();
    expect((await host.refusal(SOURCE, { sink, policy: { outputBytes: 11_000_000 } })).code).toBe(
      "output-too-large",
    );
    expect(sink.length).toBeLessThanOrEqual(11_000_000);
  });

  test("multibyte text is read in bytes, so a character may straddle two chunks", async () => {
    const text = `a${"Ἰθάκη🏛".repeat(150_000)}`;
    host.root("run-1", { outcome_reason: text });
    expect(spans(await host.prepare(SOURCE))[0]!.outcomeReason === text).toBe(true);
  });

  test("a value that comes back short refuses instead of exporting a cut one", async () => {
    host.root("run-1", { outcome_reason: "x".repeat(3 * VALUE_CHUNK_BYTES) });
    class Short extends ActivityEvidence {
      override chunk(...args: Parameters<ActivityEvidence["chunk"]>) {
        const bytes = super.chunk(...args);
        return args[2] === VALUE_CHUNK_BYTES ? bytes.subarray(0, 1000) : bytes;
      }
    }
    expect(
      await host.refusal(SOURCE, { instruments: { openActivity: (path) => new Short(path) } }),
    ).toEqual({
      code: "activity-changed",
      retry: true,
      source: "activity",
      column: "outcome_reason",
    });
  });
});

describe("the SQLite capability gate", () => {
  type Row = Record<string, unknown>;
  const answering = (probe: Row | Error, version: Row | Error = new Error("no version")) => ({
    query: (sql: string) => ({
      get: () => {
        const answer = sql.includes("octet_length") ? probe : version;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    }),
  });
  const MISSING = new Error("no such function: octet_length");
  const old = { v: "3.42.0", src: "2023-05-16" };
  const good = { v: "3.43.0", src: "2023-08-24", a: 1n, b: 2n, t: "integer" };
  const failing = (code: string) => Object.assign(new Error("failed"), { code });
  const CASES: [string, ReturnType<typeof answering>, Partial<SqliteCapability> & Row][] = [
    ["supported", answering(good), { octetLength: "supported", version: "3.43.0" }],
    [
      "old",
      answering(MISSING, old),
      { octetLength: "unsupported", reason: "sqlite-version", retry: false, version: "3.42.0" },
    ],
    [
      "missing in a new version",
      answering(MISSING, { v: "3.45.1", src: "x" }),
      { octetLength: "unknown", reason: "probe-error", retry: false },
    ],
    [
      "missing, version unread",
      answering(MISSING),
      { octetLength: "unknown", reason: "probe-error", version: null },
    ],
    [
      "wrong answer",
      answering({ ...good, a: 2n }),
      { octetLength: "unsupported", reason: "probe-mismatch", retry: false },
    ],
    [
      "corrupt",
      answering(failing("SQLITE_CORRUPT"), good),
      { octetLength: "unknown", reason: "probe-error", retry: false, version: "3.43.0" },
    ],
    [
      "busy",
      answering(failing("SQLITE_BUSY"), good),
      { octetLength: "unknown", reason: "probe-error", retry: true },
    ],
  ];

  test("says only what was observed", () => {
    for (const [name, db, expected] of CASES)
      expect([name, probeSqlite(db as never)]).toEqual([name, expect.objectContaining(expected)]);
  });

  test("the library this process loaded passes, and is reported from the app's own database", () => {
    const loaded = host.db
      .query("SELECT sqlite_version() AS v, sqlite_source_id() AS src")
      .get() as Row;
    expect(probeSqlite(host.db)).toEqual({
      version: loaded.v as string,
      sourceId: loaded.src as string,
      octetLength: "supported",
    });
  });

  test("every failing answer refuses the whole export before anything is read", async () => {
    host.root();
    for (const [name, db, expected] of CASES.slice(1)) {
      let opened = 0;
      const stream = evidenceStream(SOURCE),
        sink = new MemorySink(),
        watch = observed();
      class Gated extends ActivityEvidence {
        override probe() {
          return probeSqlite(db as never);
        }
      }
      const refusal = await host.refusal(stream, {
        sink,
        backend: { id: "claude", openEvidence: async () => (opened++, stream) },
        instruments: { openActivity: (path) => new Gated(path, watch.activity) },
      });
      const { version, sourceId } = probeSqlite(db as never);
      expect({ name, ...refusal }).toEqual({
        name,
        code: "activity-size-unenforceable",
        retry: expected.retry === true,
        reason: expected.reason as never,
        sqlite: { version, sourceId },
        required: "octet_length (SQLite ≥ 3.43)",
      });
      expect(opened + sink.length + host.granted + watch.seen.statements.length).toBe(0);
    }
  });

  test("a database that is not in WAL mode has no snapshot to read", async () => {
    host.db.exec("PRAGMA journal_mode = DELETE");
    expect(await host.refusal(SOURCE)).toEqual({
      code: "activity-snapshot-unavailable",
      retry: false,
      source: "activity",
    });
  });
});

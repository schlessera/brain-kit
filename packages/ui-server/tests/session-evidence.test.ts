import { Database } from "bun:sqlite";
import { attachWorkspace, CallLookup } from "../src/db/evidence-workspace.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_EVIDENCE_POLICY } from "../src/session-evidence/policy.js";
import { validateEvidence } from "../src/session-evidence/validate.js";
import {
  claudeLine,
  EvidenceHost,
  evidenceStream,
  lines,
  MemorySink,
  piEntry,
  piHeader,
  piMessage,
  toolResult,
  toolUse,
  type EvidenceRun,
} from "./helpers/evidence-fixture.js";
import { claudeHistory, piHistory, recordActivity, SECRETS } from "./helpers/evidence-histories.js";

const GOLDENS = join(import.meta.dir, "fixtures/session-evidence");
let host: EvidenceHost;
beforeEach(() => {
  host = new EvidenceHost();
});
afterEach(() => host.close());

const ofType = (run: EvidenceRun, type: string) =>
  run.records.filter((record) => record.type === type);
const coverage = (run: EvidenceRun) => run.prepared.coverage;

describe("one session's evidence", () => {
  const HISTORIES = [
    ["claude", "claude-jsonl", claudeHistory],
    ["pi", "pi-jsonl", piHistory],
  ] as const;

  for (const [name, kind, history] of HISTORIES)
    test(`${name}: the file is the reviewed one, byte for byte, however the source arrives`, async () => {
      recordActivity(host);
      const source = lines(history());
      const run = await host.prepare(source, { kind });
      const golden = join(GOLDENS, `${name}.export.jsonl`);
      if (process.env.UPDATE_EVIDENCE_GOLDENS === "1") writeFileSync(golden, run.text);
      expect(run.text).toBe(readFileSync(golden, "utf8"));
      for (const chunk of [1, 77, 4096])
        expect((await host.prepare(evidenceStream(source, kind, { chunk }))).text).toBe(run.text);
      // A writer that is active meanwhile does not change what a second run says.
      host.root("run-late", { session_id: "22222222-2222-4222-8222-222222222222" });
      expect((await host.prepare(source, { kind })).text).toBe(run.text);
    });

  for (const [name, kind, history] of HISTORIES)
    test(`${name}: nothing withheld appears in the file or its coverage`, async () => {
      recordActivity(host);
      const run = await host.prepare(lines(history()), { kind });
      const { records: _, ...outside } = { ...run };
      for (const secret of SECRETS) {
        expect(run.text).not.toContain(secret);
        expect(JSON.stringify(outside)).not.toContain(secret);
      }
      expect(coverage(run).retained).toBe("partial");
      expect(coverage(run).omissions.map((omission) => omission.reason)).toEqual(
        name === "claude"
          ? [
              "attachment",
              "config-path",
              "credential-field",
              "principal",
              "reasoning",
              "runtime-config",
              "unverifiable-call",
            ]
          : [
              "attachment",
              "config-path",
              "credential-field",
              "principal",
              "reasoning",
              "runtime-config",
              "unsupported",
            ],
      );
      expect(coverage(run).gaps).toEqual({
        kinds: [{ kind: "activity-pruned", count: 1 }],
        list: [{ kind: "activity-pruned", seq: run.prepared.records }],
        listComplete: true,
      });
    });

  test("an archived gzip transcript gives the same records as the live file", async () => {
    const source = lines(claudeHistory());
    const live = await host.prepare(source),
      archived = await host.prepare(source, { kind: "claude-jsonl-gz" });
    expect(archived.records.slice(1, -1)).toEqual(live.records.slice(1, -1));
    expect(archived.prepared.coverage.inspectedBytes).toBe(live.prepared.coverage.inspectedBytes);
  });

  test("the finished file validates, and a damaged one does not", async () => {
    recordActivity(host);
    const sink = new MemorySink();
    const { prepared } = await host.prepare(lines(piHistory()), { kind: "pi-jsonl", sink });
    const check = (bytes: Uint8Array, chunk = 1000) =>
      validateEvidence(
        (async function* () {
          for (let at = 0; at < bytes.length; at += chunk) yield bytes.subarray(at, at + chunk);
        })(),
        prepared,
      );
    const bytes = sink.bytes();
    const good = await check(bytes);
    expect(good).toEqual({
      bytes: bytes.length,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    });
    expect(await check(bytes, 1)).toEqual(good);
    const text = Buffer.from(bytes).toString();
    const damaged = [
      text.slice(0, -1),
      text.slice(0, text.lastIndexOf('{"type":"coverage"')),
      text.replace('"seq":3,', '"seq":4,'),
      text.replace('"seq":5,', '"seq":5'),
      `${text}{"seq":1,"late":true}\n`,
    ];
    for (const value of damaged)
      expect(
        await check(Buffer.from(value)).then(
          () => "accepted",
          () => "refused",
        ),
      ).toBe("refused");
  });

  test("a backend without the stream, or without this session, is refused by name", async () => {
    let histories = 0;
    const getHistory = async () => {
      histories++;
      return [];
    };
    const without = { id: "mentor", getHistory };
    const empty = { ...without, openEvidence: async () => null };
    for (const backend of [without, empty]) {
      const sink = new MemorySink();
      expect(await host.refusal("", { backend, sink })).toEqual({
        code: "source-unsupported",
        retry: false,
        source: "transcript",
      });
      expect(sink.length).toBe(0);
    }
    expect(histories).toBe(0);
  });

  test("the export's own modules never read a whole history or parse a whole record", () => {
    const sources = [
      ...new Bun.Glob("packages/ui-server/src/session-evidence/*.ts").scanSync(
        join(import.meta.dir, "../../.."),
      ),
      ...new Bun.Glob("packages/ui-backend-*/src/session-evidence.ts").scanSync(
        join(import.meta.dir, "../../.."),
      ),
      ...new Bun.Glob("packages/ui-server/src/db/evidence-*.ts").scanSync(
        join(import.meta.dir, "../../.."),
      ),
    ];
    expect(sources.length).toBeGreaterThan(15);
    for (const path of sources) {
      const text = readFileSync(join(import.meta.dir, "../../..", path), "utf8").replaceAll(
        /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
        "",
      );
      expect([
        path,
        /getHistory|JSON\.parse|readFileSync|SessionManager\.list|length\(CAST/.exec(text)?.[0],
      ]).toEqual([path, undefined]);
    }
  });
});

describe("what a source line becomes", () => {
  test("text is carried as its stored bytes, whatever its size and content", async () => {
    const text = `Ἰθάκη 🏛 "olive"\\\n\u0000 ${"ship ".repeat(200_000)}`;
    const run = await host.prepare(lines([claudeLine("user", "u1", null, 0, text)]));
    expect(ofType(run, "user_message")[0]!.text === text).toBe(true);
    // Escapes the source chose are kept rather than rewritten.
    const raw = `{"type":"user","uuid":"u1","message":{"content":"\\u0053wift \\/ \\ud83d\\udef6"}}\n`;
    expect((await host.prepare(raw)).text).toContain(`"text":"\\u0053wift \\/ \\ud83d\\udef6"`);
  });

  test("lines that are not records are gaps where they stood, and an unfinished last line is said", async () => {
    const run = await host.prepare(
      `${lines([claudeLine("user", "u1", null, 0, "one"), "{broken", "", "   "])}${lines([
        claudeLine("user", "u2", "u1", 1, "two"),
      ])}{"type":"user","uu`,
    );
    expect(ofType(run, "user_message").map((record) => record.text)).toEqual(["one", "two"]);
    expect(coverage(run)).toMatchObject({
      retained: "partial",
      trailingPartial: true,
      gaps: { kinds: [{ kind: "record-unsupported", count: 1 }], list: [{ seq: 1 }] },
    });
    const binary = Buffer.concat([
      Buffer.from('{"type":"user","message":{"content":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}}\n'),
    ]);
    expect(coverage(await host.prepare(evidenceStream(binary))).gaps.kinds).toEqual([
      { kind: "record-unsupported", count: 1 },
    ]);
  });

  test("the gap list stops at its bound and says so, while the count goes on", async () => {
    const run = await host.prepare("{broken\n".repeat(1_001));
    expect(coverage(run).gaps.kinds).toEqual([{ kind: "record-unsupported", count: 1_001 }]);
    expect(coverage(run).gaps.list).toHaveLength(1_000);
    expect(coverage(run).gaps.listComplete).toBe(false);
  });

  test("a result is withheld unless its own call shows it may be exported", async () => {
    const cases: [string, unknown, string][] = [
      ["Read", { file_path: "notes/ships.md" }, "safe"],
      ["Bash", { command: "ls" }, "safe"],
      ["Read", { file_path: "/home/mentor/.claude/settings.json" }, "config-path"],
      ["read", { path: "deep/.pi/agent/models.json" }, "config-path"],
      ["Read", { file_path: "KEYS/Harbour.PEM" }, "config-path"],
      ["Read", { file_path: "harbour\\.env.local" }, "config-path"],
      ["mcp__brain__brain_read", { path: "brain.config.ts" }, "config-path"],
      ["brain_read_many", { requests: [{ path: "a.md" }, { path: "auth.json" }] }, "config-path"],
      ["brain_read_many", { paths: ["a.md", "credentials.toml"] }, "config-path"],
      ["Read", { file_path: "/etc/ithaca/host.json" }, "config-path"],
      ["Read", { file_path: `${"a/".repeat(2100)}ships.md` }, "unverifiable-call"],
      ["Read", { url: "ships.md" }, "unverifiable-call"],
      ["Read", {}, "unverifiable-call"],
      ["n".repeat(300), { path: "ships.md" }, "unverifiable-call"],
    ];
    const source = lines(
      cases.flatMap(([name, input], index) => [
        claudeLine("assistant", `a${index}`, null, 1, [toolUse(`call-${index}`, name, input)]),
        claudeLine("user", `u${index}`, `a${index}`, 2, [toolResult(`call-${index}`, "contents")]),
      ]),
    );
    const run = await host.prepare(source, { settings: { files: ["/etc/ithaca/host.json"] } });
    expect(
      ofType(run, "tool_result").map(({ content }) =>
        typeof content === "string" ? "safe" : (content as { excluded: string }).excluded,
      ),
    ).toEqual(cases.map(([, , verdict]) => verdict));
  });

  test("a call id used twice keeps the more careful verdict", async () => {
    const call = (uuid: string, path: string) =>
      claudeLine("assistant", uuid, null, 1, [toolUse("same", "Read", { file_path: path })]);
    const run = await host.prepare(
      lines([
        call("a1", "x/.env"),
        call("a2", "ships.md"),
        claudeLine("user", "u1", "a2", 2, [toolResult("same", "olive-tree-bed")]),
      ]),
    );
    expect(run.text).not.toContain("olive-tree-bed");
  });

  test("more than 65,536 calls that need the lookup are all matched", async () => {
    const count = 65_600;
    const source: unknown[] = [];
    for (let index = 0; index < count; index++)
      source.push(
        claudeLine("assistant", `a${index}`, null, 1, [
          toolUse(`c${index}`, "Read", { file_path: index % 2 ? "x/.env" : "ships.md" }),
        ]),
      );
    for (let index = 0; index < count; index++)
      source.push(
        claudeLine("user", `u${index}`, null, 2, [toolResult(`c${index}`, `row ${index}`)]),
      );
    const run = await host.prepare(lines(source));
    const results = ofType(run, "tool_result");
    expect(results).toHaveLength(count);
    expect(
      results.every(({ content }, index) =>
        index % 2
          ? (content as { excluded: string }).excluded === "config-path"
          : content === `row ${index}`,
      ),
    ).toBe(true);
    expect(coverage(run).lookup).toEqual({ keys: count });
    expect(run.prepared.workspaceBytes).toBe(host.granted);
  }, 120_000);
});

describe("limits", () => {
  const user = (text: string) => JSON.stringify(claudeLine("user", "u1", null, 0, text));
  const padded = (bytes: number) => user("x".repeat(bytes - user("").length));

  test("the shipped limits are the ruled ones", () => {
    const MIB = 1024 * 1024;
    expect(DEFAULT_EVIDENCE_POLICY).toEqual({
      outputBytes: 128 * MIB,
      sourceBytes: 256 * MIB,
      recordBytes: 16 * MIB,
      indexEntries: 200_000,
    });
  });

  test("record cap: a line at the shipped cap is exported and one byte more refuses", async () => {
    const cap = DEFAULT_EVIDENCE_POLICY.recordBytes;
    for (const bytes of [cap - 1, cap]) {
      const run = await host.prepare(`${padded(bytes)}\n`);
      expect((ofType(run, "user_message")[0]!.text as string).length).toBe(bytes - user("").length);
    }
    for (const ending of ["\n", ""])
      expect(await host.refusal(`${padded(cap + 1)}${ending}`)).toEqual({
        code: "record-too-large",
        retry: false,
        source: "transcript",
        limitBytes: cap,
        observedBytes: cap + 1,
      });
  }, 60_000);

  test("source cap: counts decompressed transcript bytes and stored Activity bytes together", async () => {
    host.root("run-1", { attrs: JSON.stringify({ note: "x".repeat(500) }) });
    const source = lines([claudeLine("user", "u1", null, 0, "one ".repeat(100))]);
    const total = (await host.prepare(source)).prepared.coverage.inspectedBytes;
    expect(total).toBeGreaterThan(source.length + 500);
    for (const kind of ["claude-jsonl", "claude-jsonl-gz"] as const) {
      for (const sourceBytes of [total, total + 1])
        expect(
          (await host.prepare(source, { kind, policy: { sourceBytes } })).prepared.records,
        ).toBe(2);
      for (const sourceBytes of [total - 1, source.length - 1])
        expect(await host.refusal(source, { kind, policy: { sourceBytes } })).toMatchObject({
          code: "source-too-large",
          limitBytes: sourceBytes,
        });
    }
  });

  test("output cap: refuses before the sink holds one byte more", async () => {
    recordActivity(host);
    const source = lines(claudeHistory());
    const { bytes } = (await host.prepare(source)).prepared;
    for (const outputBytes of [bytes, bytes + 1])
      expect((await host.prepare(source, { policy: { outputBytes } })).prepared.bytes).toBe(bytes);
    const sink = new MemorySink();
    expect(await host.refusal(source, { policy: { outputBytes: bytes - 1 }, sink })).toMatchObject({
      code: "output-too-large",
      limitBytes: bytes - 1,
    });
    expect(sink.length).toBeLessThan(bytes);
    // A record that expands on the way out meets the same cap.
    const control = lines([claudeLine("user", "u1", null, 0, "\u0001".repeat(50_000))]);
    const small = new MemorySink();
    expect(
      (await host.refusal(control, { policy: { outputBytes: 100_000 }, sink: small })).code,
    ).toBe("output-too-large");
    expect(small.length).toBeLessThanOrEqual(100_000);
  });

  test("a full workspace refuses for capacity, in either pass", async () => {
    const call = lines([claudeLine("assistant", "a1", null, 1, [toolUse("c1", "Bash", {})])]);
    host.capacity = 0;
    for (const source of [call, lines([claudeLine("user", "u1", null, 0, "one")])])
      expect(await host.refusal(source)).toEqual({ code: "artifact-capacity", retry: true });
  });

  test("a source that ends before its admitted size, or is not what it says, refuses", async () => {
    const source = lines([claudeLine("user", "u1", null, 0, "one")]);
    expect(
      await host.refusal(
        evidenceStream(source, "claude-jsonl", { storedBytes: source.length + 1 }),
      ),
    ).toEqual({ code: "source-changed", retry: true, source: "transcript" });
    const torn = evidenceStream(source, "claude-jsonl");
    expect(
      await host.refusal({
        ...torn,
        kind: "claude-jsonl-gz",
        admitted: { storedBytes: source.length, compressed: true },
      }),
    ).toEqual({ code: "source-unsupported", retry: false, source: "transcript" });
  });

  test("cancelling stops the job in either pass and leaves nothing open", async () => {
    recordActivity(host);
    for (const stop of ["admission", "transcript-dropped"] as const) {
      const stopping = new AbortController(),
        stream = evidenceStream(lines(claudeHistory()));
      expect(
        await host.refusal(stream, {
          signal: stopping.signal,
          instruments: { onCheckpoint: (kind) => kind === stop && stopping.abort() },
        }),
      ).toEqual({ code: "cancelled", retry: true });
      expect(stream.closed).toBeGreaterThan(0);
    }
  });

  test("a lookup larger than SQLite's cache still leaves a file the paging cursor can use", () => {
    const workspace = host.workspace(),
      lookup = new CallLookup(workspace),
      key = new Uint8Array(16);
    for (let at = 0; at < 150_000; at++) {
      new DataView(key.buffer).setUint32(0, Math.imul(at, 0x9e3779b1));
      lookup.record(key, "safe");
    }
    lookup.finish();
    using db = new Database(":memory:");
    attachWorkspace(db, workspace, lookup.grantedBytes);
    expect(db.query("SELECT count(*) AS n FROM job.calls").get()).toEqual({ n: 150_000 });
    expect(db.query("PRAGMA job.quick_check").get()).toEqual({ quick_check: "ok" });
  });

  test("the lookup file is private to the server", async () => {
    let mode = 0;
    const workspace = host.workspace();
    host.workspace = () => workspace;
    await host.prepare(lines(claudeHistory()), {
      instruments: {
        onCheckpoint: (kind) =>
          kind === "transcript-end" && (mode = statSync(workspace.path).mode & 0o777),
      },
    });
    expect(mode).toBe(0o600);
    expect(readFileSync(workspace.path).includes("call-board")).toBe(false);
  });
});

describe("pi branches", () => {
  const user = (id: string, parentId: string | null) =>
    piMessage(id, parentId, 1, { role: "user", content: id });
  const branches = (run: EvidenceRun) => ofType(run, "branches")[0]!;
  const active = (run: EvidenceRun) =>
    (branches(run).activeSeqs as [number, number][]).flatMap(([from, to]) =>
      run.records.slice(from, to + 1).map((record) => record.text),
    );

  test("the active branch is the path from the last entry to its root", async () => {
    const run = await host.prepare(
      lines([
        piHeader(),
        user("a", null),
        user("b", "a"),
        user("c", "b"),
        user("d", "a"),
        user("e", "d"),
      ]),
      { kind: "pi-jsonl" },
    );
    expect(active(run)).toEqual(["a", "d", "e"]);
    expect(ofType(run, "user_message").map((record) => record.parentId)).toEqual([
      null,
      "a",
      "b",
      "a",
      "d",
    ]);
  });

  test("Activity records are never part of a branch", async () => {
    recordActivity(host);
    const run = await host.prepare(lines([piHeader(), user("a", null)]), { kind: "pi-jsonl" });
    expect(branches(run).activeSeqs).toEqual([[2, 2]]);
  });

  test("a missing parent is a gap; a cycle or a repeated id leaves membership unknown", async () => {
    const prepare = (entries: unknown[]) =>
      host.prepare(lines([piHeader(), ...entries]), { kind: "pi-jsonl" });
    const missing = await prepare([user("a", "gone"), user("b", "a")]);
    expect(coverage(missing).gaps.list).toEqual([{ kind: "broken-parent", seq: 2 }]);
    expect(active(missing)).toEqual(["a", "b"]);
    expect(branches(await prepare([user("a", "b"), user("b", "a")]))).toMatchObject({
      status: "unknown",
      reason: "cycle",
    });
    const repeated = await prepare([user("a", null), user("a", null)]);
    expect(branches(repeated)).toMatchObject({ status: "unknown", reason: "duplicate-id" });
    expect(ofType(repeated, "user_message")).toHaveLength(2);
  });

  test("at the shipped index size membership is computed, and one entry more makes it unknown with every record kept", async () => {
    const limit = DEFAULT_EVIDENCE_POLICY.indexEntries;
    for (const count of [limit - 1, limit, limit + 1]) {
      const source = [JSON.stringify(piHeader())];
      for (let index = 0; index < count; index++)
        source.push(
          `{"type":"custom","id":"e${index}","parentId":${index ? `"e${index - 1}"` : null}}`,
        );
      const sink = new MemorySink();
      const { prepared, text } = await host.prepare(`${source.join("\n")}\n`, {
        kind: "pi-jsonl",
        sink,
      });
      expect(prepared.records).toBe(count + 1);
      const last = text.slice(text.lastIndexOf('{"seq":'));
      expect(last).toStartWith(
        `{"seq":${count + 1},"source":"transcript","type":"omitted","sourceId":"e${count - 1}","parentId":"e${count - 2}"`,
      );
      const trailer = text.slice(text.lastIndexOf('{"type":"branches"'));
      expect(trailer).toStartWith(
        count <= limit
          ? `{"type":"branches","status":"computed","matching":"digest-128","indexedEntries":${count},"activeSeqs":[[2,${count + 1}]]}`
          : `{"type":"branches","status":"unknown","matching":"digest-128","indexedEntries":${limit},"reason":"index-limit"}`,
      );
      expect(prepared.coverage.gaps.kinds).toEqual([]);
    }
  }, 120_000);

  test("an entry type added later holds its place", async () => {
    const run = await host.prepare(
      lines([piHeader(), piEntry("harbour_note", "a", null, 1, { data: "olive-tree-bed" })]),
      { kind: "pi-jsonl" },
    );
    expect(ofType(run, "omitted")).toEqual([
      expect.objectContaining({ sourceId: "a", reason: "unsupported", entryType: "harbour_note" }),
    ]);
    expect(run.text).not.toContain("olive-tree-bed");
  });
});

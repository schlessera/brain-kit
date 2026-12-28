import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "../../packages/core/tests/git-fixture";
import {
  directoryBatch,
  GitArchiveStore,
  publishBatch,
  readArchive,
  screenRecord,
  type ArchiveKind,
} from "../ci-archive";
import { evidenceMarkdown, evidenceReport } from "../ci-evidence-report";
import { validateWorkEvent } from "../ci-throughput";
import { archiveInputs, markdown, summarize, type ReportInputs } from "../ci-timings";

const repository = "odysseus/chronicle",
  ref = "refs/heads/brain-ci-metrics",
  at = "2026-07-12T10:00:00Z",
  later = "2026-07-12T10:04:00.000Z",
  ms = Date.parse(at),
  sha = "a".repeat(40),
  tree = "c".repeat(40),
  merge = "d".repeat(40);
const SECRET = "Penelope waits at the loom",
  FIELD = "weaverName";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-schema-"));
  dirs.push(dir);
  return dir;
};

type Row = Record<string, any>;
const base = { version: 1, repository };
/** One full record per archived kind, with every optional part a collector writes. */
const ROWS: Record<ArchiveKind, Row> = {
  run: {
    ...base,
    version: 2,
    collectedAt: later,
    run: {
      id: 12,
      attempt: 1,
      workflow: "CI",
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      head: sha,
      branch: "feat/ithaca-loom",
      headRepository: repository,
      createdAt: at,
      startedAt: at,
      status: "completed",
      conclusion: "failure",
      prs: [42],
      attribution: "exact PR head SHA",
    },
    jobs: [
      {
        id: 121,
        name: "unit (${{ github.event_name == 'push' && 'main' || 'pr' }})",
        category: "unit",
        conclusion: "failure",
        labels: ["ubuntu-24.04"],
        execution: "observed",
        createdAt: at,
        startedAt: at,
        completedAt: later,
        seconds: 240,
        steps: [{ number: 1, name: "Unit proof", conclusion: "failure", seconds: 200.5 }],
        resource: {
          category: "unit",
          shard: "1/2",
          checkout: { sha, tree, parents: [merge] },
          elapsedSeconds: 210,
          phases: [{ name: "tests", elapsedSeconds: 200, success: false }],
          machine: {
            logicalCpus: 4,
            totalBytes: 16e9,
            activeCpuSeconds: 300.25,
            sampledPeakUsedBytes: 4e9,
          },
        },
        resourceProblem: null,
      },
      {
        id: 122,
        name: "browser",
        category: "browser",
        conclusion: "skipped",
        labels: [],
        execution: "excluded",
        createdAt: null,
        startedAt: null,
        completedAt: null,
        seconds: null,
        steps: [],
        resource: null,
        resourceProblem: "Error: Resource receipt missing or ambiguous",
      },
    ],
    problems: ["TimingBudgetStop: request limit 200 reached before actions/jobs/121/logs"],
    selection: { selections: { unit: "true", browser: "false" }, retained: ["layout"] },
    selectionProblem: "SyntaxError: unreadable response",
    context: { cadence: "feedback", global: false, head: sha },
    candidate: { head: sha, base: merge, checkout: { sha, tree, parents: [merge] } },
    evidenceProblem: "Error: Timing evidence head mismatch",
  },
  pull: {
    ...base,
    number: 42,
    collectedAt: later,
    createdAt: at,
    mergedAt: later,
    closedAt: later,
    head: sha,
    merge,
    baseBranch: "main",
    changedFiles: 2,
    additions: 5,
    deletions: 0,
    timeline: [{ event: "ready_for_review", at }],
    problems: ["Timeline unavailable: Error: Invalid PR timeline"],
    mergeObject: { sha: merge, tree, parents: [sha] },
    mergedByApp: true,
  },
  coordinator: {
    ...base,
    collectedAt: later,
    run: 900,
    attempt: 1,
    createdAt: at,
    conclusion: null,
    cancelled: null,
    problem: "Error: Coordinator job unavailable",
  },
  event: {
    ...base,
    id: "work-1",
    kind: "wait-started",
    at,
    worker: "worker-1",
    task: "ithaca-42",
    orchestrator: "fleet-1",
    reason: "ci",
    pr: 42,
  },
  collection: {
    ...base,
    id: "hour-1",
    collectedAt: later,
    status: "partial",
    since: "2026-07-12",
    until: later,
    requestedRun: null,
    expected: [{ run: 12, attempts: 2 }],
    resourcesRequested: false,
    observationProblems: ["merge workflow inventory unavailable"],
    errors: [
      {
        run: 12,
        attempt: 2,
        error:
          "Error: GitHub evidence unavailable (actions/runs/12/attempts/2/jobs?per_page=100&page=1): gh: HTTP 502",
      },
    ],
    requestBudget: {
      limit: 200,
      reserve: 500,
      requests: 200,
      remaining: null,
      stopped: "quota reserve 500 reached before pulls/42",
    },
    seed: {
      run: 99,
      artifact: 77,
      snapshots: 1,
      pulls: 1,
      coordinator: 0,
      error: "Error: Seed records refused",
    },
  },
  enrichment: {
    ...base,
    collectedAt: later,
    expectedPRs: [42],
    errors: [{ pr: 42, problem: "Squash identity unavailable: Error: Invalid PR timeline" }],
  },
  reservations: {
    ...base,
    collectedAt: later,
    sourceRef: "refs/heads/brain-integration-reservation",
    sourceHead: sha,
    leases: [
      {
        id: "1".repeat(32),
        pr: 42,
        head: sha,
        base: merge,
        acquired: ms,
        expires: ms + 600000,
        cap: ms + 3600000,
        endedAt: null,
        ending: "expiry-inferred",
        sources: [sha],
      },
    ],
  },
  "red-main": {
    ...base,
    collectedAt: later,
    sourceRef: "refs/heads/brain-red-main",
    sourceHead: sha,
    since: at,
    incidents: [
      {
        run: 12,
        opened: ms,
        firstBad: merge,
        firstBadHistory: [{ sha: merge, at: ms }],
        failures: [
          {
            test: "tests/ithaca-loom.test.ts",
            category: "unit",
            reasons: ["in-affected-closure"],
            run: 12,
            sha: merge,
            escalated: "probe-reproduced",
            priorSuspectRun: null,
          },
        ],
        incident: 610,
        fixes: [46],
        expedited: [{ pr: 46, squash: sha, at: ms }],
        reported: [sha],
        cleared: { at: ms + 60000, run: null },
        sources: [sha],
      },
    ],
    flakes: [
      {
        test: "tests/sirens-call.test.ts",
        category: "browser",
        run: 13,
        sha: merge,
        at: ms,
        probe: "pending",
        issue: null,
        sources: [sha],
      },
    ],
    coordinatorScope: {
      intervals: [{ since: at, until: later }],
      status: "partial",
      error: "Error: Incomplete coordinator run pagination",
    },
  },
  source: {
    ...base,
    artifact: 1,
    run: 1001,
    createdAt: at,
    sha256: "b".repeat(64),
    records: 8,
    refused: 0,
  },
  collision: {
    ...base,
    at,
    id: "hour1",
    graph: sha,
    comparison: "built",
    heads: [
      { number: 42, head: sha, base: tree },
      { number: 43, head: merge, base: tree },
    ],
    pairs: [{ left: 42, right: 43, kind: "textual" }],
    problem: null,
  },
  escape: {
    ...base,
    at,
    run: 12,
    attempt: 1,
    escape: "inherited-red",
    evidence: `https://github.com/${repository}/issues/2934#issuecomment-42`,
    unknown: null,
  },
};
const KINDS = Object.keys(ROWS) as ArchiveKind[];

/** Every copy of a record with one unlisted field, at the top level or in one nested object. */
function widened(value: unknown, rebuild: (v: unknown) => Row, path: string): [string, Row][] {
  if (Array.isArray(value))
    return value.flatMap((part, i) =>
      widened(part, (v) => rebuild(value.map((old, j) => (i === j ? v : old))), `${path}[]`),
    );
  if (!value || typeof value !== "object") return [];
  return [
    [path, rebuild({ ...value, [FIELD]: SECRET })] as [string, Row],
    ...Object.entries(value).flatMap(([k, part]) =>
      widened(part, (v) => rebuild({ ...value, [k]: v }), `${path}.${k}`),
    ),
  ];
}

test.each(KINDS)("%s: a full collector record passes and an unlisted field never does", (kind) => {
  expect(screenRecord(kind, ROWS[kind], repository), "COLLECTOR_RECORD_PASSES").toBeNull();
  const cases = widened(ROWS[kind], (v) => v as Row, kind);
  const reasons = cases.map(([path, row]) => [path, screenRecord(kind, row, repository)] as const);
  expect(
    reasons.filter(([, reason]) => reason === null).map(([path]) => path),
    "UNLISTED_FIELD_REFUSED",
  ).toEqual([]);
  expect(JSON.stringify(reasons), "REFUSAL_REPEATS_NOTHING").not.toMatch(/Penelope|weaver/);
  // A closed walk names the place in the schema, so the refusal can be acted on.
  if (!["event", "collision", "escape"].includes(kind))
    expect(reasons).toEqual(cases.map(([path]) => [path, `${path} has an unlisted field`]));
});

test("a failed history acquisition passes with its named cause and no other text", () => {
  for (const [kind, empty, cause] of [
    ["reservations", { leases: [] }, "Reservation ref unavailable"],
    ["red-main", { incidents: [], flakes: [] }, "Red-main history unavailable"],
  ] as const) {
    const failed = { ...ROWS[kind], ...empty, sourceHead: null, error: `Error: ${cause}` };
    expect(screenRecord(kind, failed, repository)).toBeNull();
    expect(
      screenRecord(kind, { ...failed, error: `Error: ${cause}: ${SECRET}` }, repository),
      "RELAYED_CAUSE_REFUSED",
    ).toBe(`${kind} has a message no collector writes`);
  }
});

test.each([
  ["run", (r: Row) => (r.problems = [SECRET]), "run has a message no collector writes"],
  ["run", (r: Row) => (r.run.attribution = SECRET), "run.run.attribution"],
  ["run", (r: Row) => (r.run.branch = "feat/loom\u202eevil"), "run.run.branch"],
  ["run", (r: Row) => (r.run.workflow = "CI\nPenelope"), "run.run.workflow"],
  ["run", (r: Row) => (r.jobs[0].seconds = "240"), "run.jobs[].seconds"],
  ["pull", (r: Row) => (r.timeline[0].event = SECRET), "pull.timeline[].event"],
  ["pull", (r: Row) => (r.createdAt = "Jul 12 2026 (Penelope)"), "pull.createdAt"],
  ["coordinator", (r: Row) => (r.conclusion = SECRET), "coordinator.conclusion"],
  ["collection", (r: Row) => (r.status = SECRET), "collection.status"],
  ["enrichment", (r: Row) => (r.errors[0].pr = SECRET), "enrichment.errors[].pr"],
  ["reservations", (r: Row) => (r.leases[0].ending = SECRET), "reservations.leases[].ending"],
  ["red-main", (r: Row) => (r.flakes[0].test = SECRET), "red-main.flakes[].test"],
  ["source", (r: Row) => (r.records = SECRET), "source.records"],
  ["source", (r: Row) => (r.version = SECRET), "unknown source version"],
] as [ArchiveKind, (r: Row) => unknown, string][])(
  "%s: a listed field holds only its own form (%#)",
  (kind, change, place) => {
    const row = structuredClone(ROWS[kind]);
    change(row);
    const reason = screenRecord(kind, row, repository);
    expect(reason, "VALUE_OUTSIDE_ITS_FORM_REFUSED").not.toBeNull();
    expect(reason).toContain(place);
    expect(reason, "REFUSAL_REPEATS_NOTHING").not.toContain("Penelope");
  },
);

const EVENTS: Row[] = [
  ...["work-started", "work-finished", "preempted"].map((kind) => ({
    ...base,
    id: kind,
    kind,
    at,
    worker: "worker-1",
    task: "ithaca-42",
  })),
  ...["incident", "revert", "expedited-fix", "failure-classified"].map((kind) => ({
    ...base,
    id: kind,
    kind,
    at,
    pr: 42,
    run: 12,
    attempt: 1,
    evidence: `https://github.com/${repository}/actions/runs/12`,
    ...(kind === "failure-classified" ? { classification: "test" } : {}),
  })),
];
test.each(EVENTS.map((e) => [e.kind, e] as const))("%s takes no free text", (kind, event) => {
  expect(screenRecord("event", event, repository)).toBeNull();
  const local = event.worker !== undefined;
  for (const extra of [
    { reason: SECRET },
    { at: "Jul 12 2026 (Penelope)" },
    { worker: SECRET },
    { task: SECRET },
    ...(kind === "failure-classified" ? [] : [{ classification: "test" }]),
    ...(local
      ? [{ evidence: SECRET }]
      : [
          { reason: "other" },
          ...["?by=Penelope", "#Penelope", "/job/Penelope"].map((suffix) => ({
            evidence: event.evidence + suffix,
          })),
        ]),
  ]) {
    const reason = screenRecord("event", { ...event, ...extra }, repository);
    expect(reason, `FREE_TEXT_REFUSED ${Object.keys(extra)}`).not.toBeNull();
    expect(reason).not.toContain("Penelope");
  }
});

test("listed reasons and public evidence links still pass", () => {
  const local = { ...base, id: "e", at, worker: "worker-1", task: "ithaca-42" };
  for (const kind of ["wait-started", "wait-finished", "preempted"])
    for (const reason of ["reservation", "ci", "review", "conflict", "other"])
      expect(validateWorkEvent({ ...local, kind, reason }).reason).toBe(reason as never);
  expect(() => validateWorkEvent({ ...local, kind: "wait-started" })).toThrow(
    "Wait reason required",
  );
  for (const path of [
    "issues/42#issuecomment-7",
    "pull/42#discussion_r7",
    "pull/42#pullrequestreview-7",
    "pull/42",
    "actions/runs/12/job/7",
    "actions/runs/12/attempts/2",
  ])
    expect(
      validateWorkEvent({
        ...base,
        id: "e",
        at,
        kind: "incident",
        pr: 42,
        evidence: `https://github.com/${repository}/${path}`,
      }).kind,
    ).toBe("incident");
  const row = {
    version: 2,
    id: "merge-7-1-confirmation",
    repository,
    kind: "merge",
    at,
    pr: 42,
    merge: {
      request: "merge-7-1",
      phase: "confirmation",
      reason: "base-advanced",
      dryRun: false,
      head: sha,
      base: merge,
      candidateHead: null,
      candidateBase: null,
    },
  };
  expect(screenRecord("event", row, repository)).toBeNull();
  expect(
    screenRecord("event", { ...row, merge: { ...row.merge, reason: SECRET } }, repository),
  ).toBe("Invalid merge event");
});

function archive() {
  const root = temporary(),
    remote = join(root, "remote.git"),
    clone = join(root, "clone");
  git(root, "init", "-q", "--bare", remote);
  mkdirSync(clone);
  git(clone, "init", "-q");
  git(clone, "remote", "add", "origin", remote);
  return { root, remote, clone, store: new GitArchiveStore(clone) };
}

test("one refused record is named and the rest are archived, with relayed failure text reduced", async () => {
  const f = archive(),
    dir = join(f.root, "hour");
  mkdirSync(dir);
  const relayed = structuredClone(ROWS.run);
  const path = "actions/runs/12/attempts/1/jobs?per_page=100&page=1";
  relayed.problems = [
    `Error: GitHub evidence unavailable (${path}): ${SECRET} (HTTP 503)`,
    `Error: GitHub evidence unavailable (${path}): ${SECRET}`,
    `Squash attribution unavailable: TypeError: ${SECRET}`,
    `Error: ${SECRET}`,
  ];
  const files = {
    "run-12-attempt-1.json": relayed,
    "pull-42.json": ROWS.pull,
    "pull-43.json": { ...ROWS.pull, number: 43, [FIELD]: SECRET },
    "enrichment.json": ROWS.enrichment,
  };
  for (const [name, row] of Object.entries(files))
    writeFileSync(join(dir, name), JSON.stringify(row));
  const result = await publishBatch(f.store, repository, await directoryBatch(dir, repository));
  expect(result.refused, "ONLY_THE_BAD_RECORD_REFUSED").toEqual([
    { kind: "pull", key: "pull-43.json", reason: "pull has an unlisted field" },
  ]);
  const { rows } = await readArchive(f.store, repository);
  expect(rows.pull.map((p) => p.number)).toEqual([42]);
  expect(rows.enrichment).toEqual([ROWS.enrichment]);
  expect(rows.run[0]!.problems, "FAILURES_KEEP_THEIR_COUNT_STAGE_AND_STATUS").toEqual([
    `Error: GitHub evidence unavailable (${path}): gh: HTTP 503`,
    `Error: GitHub evidence unavailable (${path}): no response`,
    "Squash attribution unavailable: TypeError: unreadable response",
    "unrecognized failure",
  ]);
  expect(git(f.remote, "log", "-p", ref), "NOTHING_FREE_PUBLISHED").not.toMatch(/Penelope|weaver/);
});

test("an archived record outside its schema leaves every count, is reported unknown, and stays as stored", async () => {
  const f = archive(),
    stored = (rows: Row[]) => "[\n" + rows.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n";
  const second = { ...ROWS.pull, number: 43, [FIELD]: SECRET };
  const event = { ...EVENTS[2], reason: SECRET };
  const pulls = stored([ROWS.pull, second]);
  await f.store.commit(
    null,
    new Map([
      ["2026-07/pull.json", pulls],
      ["2026-07/collection.json", stored([{ ...ROWS.collection, expected: [] }])],
      ["events/preempted.json", JSON.stringify(event) + "\n"],
    ]),
    "legacy rows",
  );
  const until = "2026-07-13T00:00:00.000Z";
  const inputs = await archiveInputs("origin", repository, at, until, f.clone);
  expect(
    inputs.operational.pulls.map((p) => p.number),
    "BAD_ROW_LEFT_OUT",
  ).toEqual([42]);
  expect(inputs.operational.events).toEqual([]);
  const options = { cadence: "daily" as const, until, now: until };
  const report = evidenceReport(inputs, options);
  expect(report.coverage.complete).toBe(false);
  expect(report.coverage.unknowns, "LEFT_OUT_ROW_IS_UNKNOWN").toContainEqual({
    field: "refusedRecords",
    reason: "2 archived records do not fit their schema and are left out of every count",
  });
  const text = evidenceMarkdown(report);
  expect(text).toContain("Refused archive records: 2.");
  expect(text).toContain(`- pull at ${new Date(at).toISOString()}: pull has an unlisted field`);
  expect(JSON.stringify(report) + text, "REPORT_REPEATS_NOTHING").not.toMatch(/Penelope|weaver/);
  // The missing hours alone cannot be what makes the coverage incomplete.
  const covered: ReportInputs = {
    ...inputs,
    collections: [
      {
        ...ROWS.collection,
        status: "completed",
        since: "2026-07-01T00:00:00Z",
        until: "2026-07-14T00:00:00Z",
        expected: [],
        observationProblems: [],
        errors: [],
        requestBudget: { ...ROWS.collection.requestBudget, stopped: null },
        seed: null,
      },
    ],
    operational: { ...inputs.operational, pulls: [] },
  };
  expect(evidenceReport({ ...covered, refused: [] } as never, options).coverage.complete).toBe(
    true,
  );
  expect(evidenceReport(covered, options).coverage.complete, "LEFT_OUT_ROW_ALONE_IS_A_GAP").toBe(
    false,
  );

  // A later write keeps the stored rows byte for byte.
  await publishBatch(f.store, repository, {
    records: [{ kind: "pull", row: { ...ROWS.pull, number: 44 } }],
    refused: [],
    sources: [],
  });
  const after = git(f.remote, "show", `${ref}:2026-07/pull.json`).split("\n");
  for (const line of pulls.trim().split("\n").slice(1, -1))
    expect(
      after.map((l) => l.replace(/,$/, "")),
      "STORED_ROW_UNCHANGED",
    ).toContain(line.replace(/,$/, ""));
});

const mergeEvent = (request: string, extra: Row = {}): Row => ({
  version: 2,
  id: `${request}-outcome`,
  repository,
  kind: "merge",
  at,
  pr: 42,
  merge: {
    request,
    phase: "outcome",
    reason: "merged",
    dryRun: false,
    head: sha,
    base: merge,
    candidateHead: null,
    candidateBase: null,
    ...extra,
  },
});
const lines = (rows: Row[]) => "[\n" + rows.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n";
const batchOf = (...records: [ArchiveKind, Row][]) => ({
  records: records.map(([kind, row]) => ({ kind, row })),
  refused: [],
  sources: [],
});
/** For each append-only kind: a stored row that fits, one that does not, and a later one to archive. */
const STORED: [string, ArchiveKind, Row, Row, Row][] = [
  [
    "escape",
    "escape",
    ROWS.escape,
    { ...ROWS.escape, run: 13, [FIELD]: SECRET },
    { ...ROWS.escape, run: 14 },
  ],
  [
    "collision",
    "collision",
    ROWS.collision,
    { ...ROWS.collision, id: "hour2", heads: [null], pairs: [], [FIELD]: SECRET },
    { ...ROWS.collision, id: "hour3" },
  ],
  [
    "merge event",
    "event",
    mergeEvent("merge-7-1"),
    mergeEvent("merge-8-1", { [FIELD]: SECRET }),
    mergeEvent("merge-9-1"),
  ],
  [
    "local event",
    "event",
    ROWS.event,
    { ...ROWS.event, id: "bad", reason: SECRET },
    { ...ROWS.event, id: "next" },
  ],
  [
    "pull",
    "pull",
    ROWS.pull,
    { ...ROWS.pull, number: 43, [FIELD]: SECRET },
    { ...ROWS.pull, number: 44 },
  ],
];

test.each(STORED)(
  "a stored %s outside its schema stops neither a report nor the next archive update",
  async (_name, kind, good, bad, next) => {
    const f = archive(),
      path = `2026-07/${kind}.json`;
    await f.store.commit(null, new Map([[path, lines([good, bad])]]), "an earlier writer");
    const before = await readArchive(f.store, repository);
    expect(before.rows[kind], "GOOD_ROW_READ").toEqual([good]);
    expect(before.refused, "BAD_ROW_NAMED").toEqual([
      expect.objectContaining({
        kind,
        at: new Date(at).toISOString(),
        reason: expect.any(String),
      }),
    ]);
    expect(JSON.stringify(before), "READER_REPEATS_NOTHING").not.toMatch(/Penelope|weaver/);
    expect(screenRecord(kind, next, repository)).toBeNull();
    const published = await publishBatch(f.store, repository, batchOf([kind, next]));
    expect(published, "NEXT_ROW_ARCHIVED").toMatchObject({ committed: true, refused: [] });
    const after = git(f.remote, "show", `${ref}:${path}`).replace(/,$/gm, "").split("\n");
    expect(after, "BAD_ROW_KEPT_AS_STORED").toContain(JSON.stringify(bad));
    expect((await readArchive(f.store, repository)).rows[kind]).toEqual(
      expect.arrayContaining([good, next]),
    );
    // The identity stays taken: a different row under it is refused and never replaces the stored one.
    if (kind === "pull") return;
    const twin =
      kind === "escape"
        ? { ...good, run: 13 }
        : good.kind === "merge"
          ? mergeEvent("merge-8-1")
          : { ...good, id: bad.id };
    expect(screenRecord(kind, twin, repository)).toBeNull();
    const again = await publishBatch(f.store, repository, batchOf([kind, twin]));
    expect(again, "TAKEN_IDENTITY_REFUSED").toMatchObject({
      committed: false,
      refused: [{ kind, reason: `conflicting immutable ${kind} identity` }],
    });
  },
);

const edited = (kind: ArchiveKind, change: (r: Row) => unknown): Row => {
  const row = structuredClone(ROWS[kind]);
  change(row);
  return row;
};
/** Rows whose every field that is there has its own form, and that no report can read. */
const BROKEN: [string, ArchiveKind, Row][] = [
  ["a capture with a null head", "collision", edited("collision", (r) => (r.heads = [null]))],
  ["a capture with a null pair", "collision", edited("collision", (r) => (r.pairs = [null]))],
  ["a capture with a text pair", "collision", edited("collision", (r) => (r.pairs = [SECRET]))],
  [
    "an incident without a first bad commit",
    "red-main",
    edited("red-main", (r) => (r.incidents[0].firstBadHistory = [])),
  ],
  [
    "an incident cleared before it opened",
    "red-main",
    edited("red-main", (r) => (r.incidents[0].cleared.at = ms - 1)),
  ],
  [
    "an incident opened at a time no date holds",
    "red-main",
    edited("red-main", (r) => {
      r.incidents[0].opened = 9e15;
      r.incidents[0].cleared = null;
    }),
  ],
  [
    "a history without its source commit",
    "red-main",
    edited("red-main", (r) => (r.sourceHead = null)),
  ],
  [
    "a history from another ref",
    "red-main",
    edited("red-main", (r) => (r.sourceRef = "refs/heads/ogygia")),
  ],
  [
    "a history that contradicts itself",
    "red-main",
    edited("red-main", (r) => r.incidents.push({ ...r.incidents[0], opened: ms + 1 })),
  ],
  [
    "a completed coordinator scope with an error",
    "red-main",
    edited("red-main", (r) => (r.coordinatorScope.status = "completed")),
  ],
  [
    "a lease without a source",
    "reservations",
    edited("reservations", (r) => (r.leases[0].sources = [])),
  ],
  [
    "a lease that ends before it starts",
    "reservations",
    edited("reservations", (r) =>
      Object.assign(r.leases[0], { endedAt: ms - 1, ending: "release" }),
    ),
  ],
  [
    "two contradicting copies of a lease",
    "reservations",
    edited("reservations", (r) => r.leases.push({ ...r.leases[0], pr: 43 })),
  ],
  [
    "a reservation history without its source commit",
    "reservations",
    edited("reservations", (r) => (r.sourceHead = null)),
  ],
  ["a run with a repeated job", "run", edited("run", (r) => r.jobs.push(r.jobs[0]))],
  ["a run without its pull requests", "run", edited("run", (r) => delete r.run.prs)],
  ["a pull without its timeline", "pull", edited("pull", (r) => delete r.timeline)],
  [
    "a manifest that expects more attempts than any run has",
    "collection",
    edited("collection", (r) => (r.expected[0].attempts = 2 ** 40)),
  ],
];
/** A valid row of the kind under its own identity. */
const other = (kind: ArchiveKind, n: number): Row =>
  kind === "run"
    ? edited(kind, (r) => {
        r.run.id = n;
        r.jobs.forEach((j: Row, i: number) => (j.id = n * 10 + i));
      })
    : kind === "pull"
      ? { ...ROWS.pull, number: n }
      : kind === "collision" || kind === "collection"
        ? { ...ROWS[kind], id: `hour-${n}` }
        : { ...ROWS[kind], collectedAt: `2026-07-12T11:${n}:00.000Z` };

test.each(BROKEN)("%s is refused alone, whether it arrives or is stored", async (_n, kind, bad) => {
  const reason = screenRecord(kind, bad, repository);
  expect(reason, "INTAKE_REFUSES").toEqual(expect.any(String));
  expect(reason, "REFUSAL_REPEATS_NOTHING").not.toMatch(/Penelope|weaver|TypeError|RangeError/);
  const good = other(kind, 20),
    next = other(kind, 21);
  const f = archive(),
    file = {
      collision: (n: number) => `collision-hour-${n}.json`,
      run: (n: number) => `run-${n}-attempt-1.json`,
      pull: (n: number) => `pull-${n}.json`,
    }[kind as string];
  // One directory per record: most kinds have a single file name.
  const names = [good, bad].map((row, i) => {
    const dir = join(f.root, "hour", String(i));
    mkdirSync(dir, { recursive: true });
    const name = file ? file(30 + i) : `${kind}.json`;
    writeFileSync(join(dir, name), JSON.stringify(row));
    return `${i}/${name}`;
  });
  const read = await directoryBatch(join(f.root, "hour"), repository);
  expect(read.records, "DIRECTORY_KEEPS_THE_REST").toEqual([{ kind, row: good }]);
  expect(read.refused).toEqual([{ kind, key: names[1]!, reason: reason! }]);

  const path = kind === "run" ? "2026-07/run/12.json" : `2026-07/${kind}.json`;
  await f.store.commit(null, new Map([[path, lines([good, bad])]]), "an earlier writer");
  const until = "2026-07-13T00:00:00.000Z",
    load = () => archiveInputs("origin", repository, at, until, f.clone);
  const inputs = await load();
  expect(inputs.refused, "STORED_ROW_NAMED").toEqual([
    { kind, at: expect.stringMatching(/^2026-07-12T/), reason: reason! },
  ]);
  for (const cadence of ["daily", "weekly"] as const) {
    const report = evidenceReport(inputs, { cadence, until, now: until });
    expect(report.coverage.refusedRecords, "BOTH_REPORTS_RUN").toEqual(inputs.refused!);
    evidenceMarkdown(report);
  }
  const published = await publishBatch(f.store, repository, batchOf([kind, next]));
  expect(published, "NEXT_ROW_ARCHIVED").toMatchObject({ committed: true, refused: [] });
  expect(
    git(f.remote, "show", `${ref}:${path}`).replace(/,$/gm, "").split("\n"),
    "BAD_ROW_KEPT_AS_STORED",
  ).toContain(JSON.stringify(bad));
  const after = await load();
  expect(after.refused, "STILL_LEFT_OUT_ALONE").toEqual(inputs.refused!);
});

/** Every copy of a row with one part removed or replaced. */
function spoiled(value: unknown, rebuild: (v: unknown) => Row, path: string): [string, Row][] {
  const out: [string, Row][] = [null, [], [null], {}, "", -1, 9e15, 1e300].map((v) => [
    `${path} = ${JSON.stringify(v)}`,
    rebuild(v),
  ]);
  if (Array.isArray(value)) {
    out.push([`${path} twice`, rebuild([...value, ...value])]);
    for (const [i, part] of value.entries())
      out.push(
        ...spoiled(part, (v) => rebuild(value.map((o, j) => (i === j ? v : o))), `${path}[]`),
      );
  } else if (value && typeof value === "object")
    for (const [k, part] of Object.entries(value)) {
      const { [k]: _gone, ...rest } = value as Row;
      out.push([`${path}.${k} removed`, rebuild(rest)]);
      out.push(...spoiled(part, (v) => rebuild({ ...value, [k]: v }), `${path}.${k}`));
    }
  return out;
}

test.each(KINDS)("%s: a row that passes never stops a report, whatever part is spoiled", (kind) => {
  const until = "2026-07-13T00:00:00.000Z",
    epochSource = {
      ref: "main",
      history: [
        { sha: merge, at, parents: [tree] },
        { sha: tree, at: "2026-07-01T00:00:00Z", parents: [sha] },
      ],
      classify: (c: { sha: string }) => ({ proofSystem: c.sha === tree }),
    };
  const rows: [string, Row][] = Object.entries(ROWS[kind]).flatMap(([k, part]) => {
    if (["version", "repository"].includes(k)) return [];
    const { [k]: _gone, ...rest } = ROWS[kind];
    return [
      [`${k} removed`, rest] as [string, Row],
      ...spoiled(part, (v) => ({ ...ROWS[kind], [k]: v }), k),
    ];
  });
  expect(rows.length).toBeGreaterThan(30);
  const stopped: string[] = [];
  let passed = 0;
  for (const [change, row] of rows)
    try {
      if (screenRecord(kind, row, repository) !== null) continue;
      passed++;
      if (kind === "run") markdown(summarize([row as never]));
      const of = (k: ArchiveKind) => (k === kind ? [row] : []);
      const inputs = {
        snapshots: of("run"),
        collections: of("collection"),
        operational: {
          pulls: of("pull"),
          events: of("event"),
          acquisitions: of("enrichment"),
          reservations: of("reservations"),
          redMain: of("red-main"),
          coordinator: of("coordinator"),
          captures: of("collision"),
          escapes: of("escape"),
        },
      } as unknown as ReportInputs;
      evidenceMarkdown(
        evidenceReport(inputs, { cadence: "weekly", until, now: until, epochSource }),
      );
    } catch (error) {
      stopped.push(`${change}: ${error}`);
    }
  expect(stopped, "ACCEPTED_ROWS_ARE_READABLE").toEqual([]);
  if (kind !== "source") expect(passed, "SOME_CHANGES_STAY_VALID").toBeGreaterThan(0);
});

test("an observation the leakage screen now refuses is left out, not reported", async () => {
  const f = archive(),
    leak = "al" + "ain";
  const bad = { ...ROWS.collision, id: leak };
  expect(screenRecord("collision", bad, repository)).toBe("refused by leakage screen");
  await f.store.commit(
    null,
    new Map([["2026-07/collision.json", lines([ROWS.collision, bad])]]),
    "before the pattern",
  );
  const { rows, refused } = await readArchive(f.store, repository);
  expect(rows.collision, "LEAK_LEFT_OUT").toEqual([ROWS.collision]);
  expect(refused.map((r) => r.reason)).toEqual(["refused by leakage screen"]);
});

test.each(STORED)(
  "a %s from another repository, month or version still stops the reader and the writer",
  async (_name, kind, good, bad, next) => {
    for (const [change, reason] of [
      [{ repository: "calypso/ogygia" }, "belongs to another repository"],
      [
        kind === "pull" ? { createdAt: "2026-08-01T00:00:00Z" } : { at: "2026-08-01T00:00:00Z" },
        "outside its month",
      ],
      [{ version: 99 }, `Unknown ${kind} version 99`],
    ] as const) {
      const f = archive();
      await f.store.commit(
        null,
        new Map([[`2026-07/${kind}.json`, lines([good, { ...bad, ...change }])]]),
        "corrupt",
      );
      const head = git(f.remote, "rev-parse", ref);
      await expect(readArchive(f.store, repository)).rejects.toThrow(reason);
      await expect(publishBatch(f.store, repository, batchOf([kind, next]))).rejects.toThrow(
        reason,
      );
      expect(git(f.remote, "rev-parse", ref), "NOTHING_PUBLISHED").toBe(head);
    }
  },
);

test("a stored record outside its schema never spreads into a newer one, and its entries still count for others", async () => {
  const f = archive(),
    // The later copy wins a merge, so only holding this one keeps it out of the others.
    bad: Row = { ...ROWS.run, collectedAt: "2026-07-12T10:06:00.000Z", [FIELD]: SECRET },
    legacy = structuredClone(bad);
  legacy.run.id = 13;
  const newer = { ...ROWS.run, collectedAt: "2026-07-12T10:05:00.000Z" },
    newerLegacy = { ...newer, run: { ...ROWS.run.run, id: 13 } };
  const wide = { ...ROWS.collection, collectedAt: at, [FIELD]: SECRET };
  const malformed = { ...ROWS.collection, id: "hour-0", expected: SECRET };
  await f.store.commit(
    null,
    new Map([
      ["2026-07/run/12.json", lines([bad])],
      ["2026-07/run.json", lines([legacy])],
      ["2026-07/collection.json", lines([wide, malformed])],
    ]),
    "an earlier writer",
  );
  const next = { ...ROWS.collection, id: "hour-2" };
  const result = await publishBatch(
    f.store,
    repository,
    batchOf(["run", newer], ["run", newerLegacy], ["collection", next]),
  );
  expect(result.refused).toEqual([]);
  const { rows, refused } = await readArchive(f.store, repository);
  expect(
    rows.run.map((r) => r.run.id),
    "NEWER_ROWS_FIT",
  ).toEqual([12, 13]);
  expect(JSON.stringify(rows)).not.toMatch(/Penelope|weaver/);
  expect(rows.collection, "EXPECTED_ATTEMPTS_KEPT").toEqual([next]);
  expect(refused.map((r) => r.kind).sort()).toEqual(["collection", "collection", "run", "run"]);
  const file = (path: string) =>
    git(f.remote, "show", `${ref}:${path}`).replace(/,$/gm, "").split("\n");
  expect(file("2026-07/run/12.json"), "STORED_RUN_KEPT").toContain(JSON.stringify(bad));
  for (const row of [wide, malformed])
    expect(file("2026-07/collection.json"), "STORED_MANIFEST_KEPT").toContain(JSON.stringify(row));
});

test("contradicting stored copies are both kept when their file is written again", async () => {
  const f = archive(),
    other = { ...ROWS.escape, escape: "harness-change" };
  await f.store.commit(
    null,
    new Map([["2026-07/escape.json", lines([ROWS.escape, other])]]),
    "an earlier writer",
  );
  const next = { ...ROWS.escape, run: 14 };
  await publishBatch(f.store, repository, batchOf(["escape", next]));
  expect((await readArchive(f.store, repository)).rows.escape, "NO_STORED_ROW_DROPPED").toEqual([
    ROWS.escape,
    other,
    next,
  ]);
  // Either stored copy arriving again is already archived.
  for (const row of [ROWS.escape, other])
    expect(await publishBatch(f.store, repository, batchOf(["escape", row]))).toMatchObject({
      committed: false,
      refused: [],
    });
});

test.each([
  ["run", "run-12-attempt-1.json"],
  ["pull", "pull-42.json"],
  ["coordinator", "coordinator-900-attempt-1.json"],
  ["collection", "collection.json"],
  ["enrichment", "enrichment.json"],
  ["reservations", "reservations.json"],
  ["red-main", "red-main.json"],
] as const)("the local report refuses a %s file with an unlisted field", (kind, name) => {
  const dir = temporary(),
    script = resolve(import.meta.dir, "../ci-timings.ts");
  const report = () =>
    Bun.spawnSync([process.execPath, script, "report", "--repo", repository, "--out", dir], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
  writeFileSync(join(dir, name), JSON.stringify(ROWS[kind]));
  const good = report();
  expect(good.exitCode, good.stderr.toString()).toBe(0);
  writeFileSync(join(dir, name), JSON.stringify({ ...ROWS[kind], [FIELD]: SECRET }));
  const bad = report();
  expect(bad.exitCode, "LOCAL_REPORT_REFUSES").toBe(1);
  expect(bad.stderr.toString()).toContain(`Invalid ${kind} record: ${kind} has an unlisted field`);
  expect(readFileSync(join(dir, "summary.json"), "utf8")).not.toMatch(/Penelope|weaver/);
});

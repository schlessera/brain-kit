import { git } from "../../packages/core/tests/git-fixture";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GitArchiveStore, publishBatch, type ArchiveKind } from "../ci-archive";
import {
  archiveSince,
  evidenceMarkdown,
  evidenceReport,
  hourRanges,
  type Cadence,
} from "../ci-evidence-report";
import { reportWorkflowProblems } from "../checks/check-ci-workflows";
import { archiveInputs, type ReportInputs } from "../ci-timings";
import type { EpochSource } from "../ci-epochs";

const repository = "odysseus/chronicle";
const HOUR = 3_600_000,
  DAY = 86_400_000;
const ms = (at: string) => Date.parse(at),
  iso = (at: number) => new Date(at).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");
const UNTIL = "2026-07-13T00:00:00.000Z",
  NOW = "2026-07-13T03:40:00.000Z";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Delivery {
  number: number;
  merged: string;
  outcome: "success" | "failure";
  lines: number;
}
/** Five deliveries in the week before the pinned date; the last one's first main run fails. */
const PRS: readonly Delivery[] = [
  { number: 41, merged: "2026-07-07T09:00:00.000Z", outcome: "success", lines: 20 },
  { number: 42, merged: "2026-07-08T09:00:00.000Z", outcome: "success", lines: 120 },
  { number: 43, merged: "2026-07-09T09:00:00.000Z", outcome: "success", lines: 30 },
  { number: 44, merged: "2026-07-10T09:00:00.000Z", outcome: "success", lines: 700 },
  { number: 45, merged: "2026-07-11T09:00:00.000Z", outcome: "failure", lines: 40 },
];
/** Creation to start for every job, by event: the runner-slot wait the report must recompute. */
const WAIT = { pull_request: 60, push: 600 } as const;
const INCIDENT = 9001,
  INCIDENT_OPENED = "2026-07-10T10:00:00.000Z",
  INCIDENT_CLEARED = "2026-07-10T11:30:00.000Z";

function run(
  id: number,
  event: "pull_request" | "push",
  head: string,
  pr: number,
  created: string,
  conclusion: string,
) {
  const start = iso(ms(created) + WAIT[event] * 1000),
    end = iso(ms(start) + 20 * 60000);
  return {
    version: 2,
    repository,
    collectedAt: iso(ms(created) + 2 * HOUR),
    run: {
      id,
      attempt: 1,
      workflow: "CI",
      path: ".github/workflows/ci.yml",
      event,
      head,
      branch: event === "push" ? "main" : `ithaca-${pr}`,
      headRepository: repository,
      createdAt: created,
      startedAt: created,
      status: "completed",
      conclusion,
      prs: [pr],
      attribution: event === "push" ? "exact merged squash SHA" : "run payload",
    },
    jobs: [
      {
        id: id * 10,
        name: "proof",
        category: "proof",
        conclusion,
        labels: [],
        execution: "observed",
        createdAt: created,
        startedAt: start,
        completedAt: end,
        seconds: 1200,
        steps: [],
        resource: null,
        resourceProblem: null,
      },
    ],
    problems: [],
  };
}
const pull = (p: Delivery) => ({
  version: 1,
  repository,
  number: p.number,
  collectedAt: iso(ms(p.merged) + HOUR),
  createdAt: iso(ms(p.merged) - 5 * HOUR),
  mergedAt: p.merged,
  closedAt: p.merged,
  head: sha(p.number),
  merge: sha(p.number + 1000),
  baseBranch: "main",
  changedFiles: 2,
  additions: p.lines,
  deletions: 0,
  timeline: [{ event: "ready_for_review", at: iso(ms(p.merged) - 3 * HOUR) }],
  problems: [],
});
const collection = (
  id: string,
  since: string,
  until: string,
  expected: { run: number; attempts: number }[],
  status = "completed",
) => ({
  version: 1,
  id,
  repository,
  collectedAt: until,
  status,
  since,
  until,
  requestedRun: null,
  expected,
  resourcesRequested: false,
  errors: [],
  requestBudget: { limit: 200, reserve: 500, requests: 4, remaining: 900, stopped: null },
  seed: null,
});
const failure = (test: string) => ({
  test,
  category: "unit",
  reasons: ["in-affected-closure"],
  run: INCIDENT,
  sha: sha(44 + 1000),
  escalated: null,
  priorSuspectRun: null,
});
const redMain = (collected: string, incidents: object[], flakes: object[] = []) => ({
  version: 1,
  repository,
  collectedAt: collected,
  sourceRef: "refs/heads/brain-integration-reservation",
  sourceHead: sha(7),
  since: iso(ms(collected) - 2 * DAY),
  incidents,
  flakes,
});
const incident = (cleared: string | null) => ({
  run: INCIDENT,
  opened: ms(INCIDENT_OPENED),
  firstBad: sha(1044),
  firstBadHistory: [{ sha: sha(1044), at: ms(INCIDENT_OPENED) }],
  failures: [failure("tests/ithaca-loom.test.ts")],
  incident: 610,
  fixes: [46],
  expedited: [],
  reported: [],
  cleared: cleared ? { at: ms(cleared), run: 9003 } : null,
  sources: [sha(7)],
});
const flake = {
  test: "tests/sirens-call.test.ts",
  category: "browser",
  run: 9002,
  sha: sha(1043),
  at: ms("2026-07-09T08:00:00.000Z"),
  probe: "passed",
  issue: null,
  sources: [sha(7)],
};
const classified = {
  version: 1,
  id: "classified-9001",
  repository,
  kind: "failure-classified",
  at: "2026-07-10T12:00:00.000Z",
  run: INCIDENT,
  attempt: 1,
  classification: "test",
  evidence: `https://github.com/${repository}/actions/runs/${INCIDENT}`,
};
const wait = (id: string, kind: string, at: string) => ({
  version: 1,
  id,
  repository,
  kind,
  at,
  worker: "worker-1",
  task: "ithaca-loom",
  reason: "ci",
});

interface Fixture {
  prs?: readonly Delivery[];
  gap?: string;
  boundary?: string;
  events?: object[];
  red?: object[] | null;
}
/** The archive's records for one world, by kind. */
function world(f: Fixture = {}) {
  const prs = f.prs ?? PRS;
  const runs = prs.flatMap((p) => [
    run(
      p.number * 10 + 1,
      "pull_request",
      sha(p.number),
      p.number,
      iso(ms(p.merged) - 2 * HOUR),
      "success",
    ),
    run(
      p.number * 10 + 2,
      "push",
      sha(p.number + 1000),
      p.number,
      iso(ms(p.merged) + 60000),
      p.outcome,
    ),
  ]);
  const expected = runs.map((r) => ({ run: r.run.id, attempts: 1 })),
    start = iso(ms(UNTIL) - 10 * DAY);
  const collections = f.gap
    ? [
        collection("before-gap", start, f.gap, expected),
        collection("after-gap", iso(ms(f.gap) + HOUR), UNTIL, []),
      ]
    : [collection("hourly", start, UNTIL, expected)];
  const red =
    f.red !== undefined
      ? f.red
      : [
          redMain("2026-07-05T00:00:00.000Z", []),
          redMain("2026-07-10T12:00:00.000Z", [incident(INCIDENT_CLEARED)], [flake]),
        ];
  const events = f.events ?? [
    classified,
    wait("wait-a", "wait-started", "2026-07-09T10:00:00.000Z"),
    wait("wait-b", "wait-finished", "2026-07-09T10:30:00.000Z"),
  ];
  return {
    runs,
    collections,
    pulls: prs.map(pull),
    red: red ?? [],
    events,
    enrichment: [
      {
        version: 1,
        repository,
        collectedAt: "2026-07-11T12:00:00.000Z",
        expectedPRs: prs.map((p) => p.number),
        errors: [],
      },
    ],
  };
}
const inputs = (w: ReturnType<typeof world>): ReportInputs => ({
  snapshots: w.runs as never,
  collections: w.collections,
  operational: {
    pulls: w.pulls as never,
    events: w.events as never,
    acquisitions: w.enrichment as never,
    reservations: [],
    redMain: w.red as never,
    coordinator: [],
  },
});

/** Main's first-parent history: each delivery's squash and one proof-system boundary, newest first. */
function history(prs: readonly Delivery[], boundary = iso(ms(UNTIL) - 10 * DAY)): EpochSource {
  const commits = [
    ...prs.map((p) => ({ sha: sha(p.number + 1000), at: p.merged })),
    { sha: sha(1), at: boundary },
    { sha: sha(2), at: iso(ms(boundary) - DAY) },
  ].sort((a, b) => ms(b.at) - ms(a.at));
  return {
    ref: "main",
    history: commits.map((c, i) => ({
      ...c,
      parents: commits[i + 1] ? [commits[i + 1]!.sha] : [],
    })),
    classify: (c) => ({ proofSystem: c.sha === sha(1) }),
  };
}
const report = (cadence: Cadence, until: string, f: Fixture = {}) =>
  evidenceReport(inputs(world(f)), {
    cadence,
    until,
    now: NOW,
    epochSource: history(f.prs ?? PRS, f.boundary),
  });

/** Publishes the world through the archive writer to a bare remote, returning a clone that reads it. */
async function archived(w: ReturnType<typeof world>) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-evidence-"));
  dirs.push(root);
  const remote = join(root, "remote.git"),
    clone = join(root, "clone");
  git(root, "init", "-q", "--bare", remote);
  mkdirSync(clone);
  git(clone, "init", "-q");
  git(clone, "remote", "add", "origin", remote);
  const records = (
    [
      ["run", w.runs],
      ["collection", w.collections],
      ["pull", w.pulls],
      ["red-main", w.red],
      ["event", w.events],
      ["enrichment", w.enrichment],
    ] as const
  ).flatMap(([kind, rows]) =>
    (rows as object[]).map((row) => ({
      kind: kind as ArchiveKind,
      row: row as Record<string, unknown>,
    })),
  );
  const published = await publishBatch(new GitArchiveStore(clone), repository, {
    records,
    refused: [],
    sources: [],
  });
  expect(published.refused).toEqual([]);
  return { root, clone };
}

test("the weekly report's numbers match a manual recomputation of the same window from the archive", async () => {
  const w = world(),
    { clone } = await archived(w);
  const loaded = await archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
  const r = evidenceReport(loaded, {
    cadence: "weekly",
    until: UNTIL,
    now: NOW,
    epochSource: history(PRS),
    archiveHead: loaded.head,
  });
  const since = ms(UNTIL) - 7 * DAY,
    inWeek = (at: string) => ms(at) >= since && ms(at) < ms(UNTIL);

  // Recomputed by hand from the fixture's own definitions.
  const merged = PRS.filter((p) => inWeek(p.merged)),
    green = merged.filter((p) => p.outcome === "success");
  expect(r.window, "WEEKLY_WINDOW").toEqual({ since: iso(since), until: UNTIL });
  expect(r.throughput.mergedInWindow, "MERGED").toBe(merged.length);
  expect(r.throughput.firstPassGreen, "FIRST_MAIN_GREEN").toEqual({
    numerator: green.length,
    denominator: merged.length,
    percent: (100 * green.length) / merged.length,
  });
  expect(r.throughput.mergedPerDay).toBeCloseTo(merged.length / 7, 10);
  expect(r.throughput.firstPassGreenPerDay).toBeCloseTo(green.length / 7, 10);
  expect(r.throughput.createToMergeSeconds, "CREATE_TO_MERGE").toEqual({
    n: 5,
    mean: 5 * 3600,
    median: 5 * 3600,
    p90: 5 * 3600,
  });
  expect(
    Object.fromEntries(Object.entries(r.throughput.sizeCohorts).map(([k, v]) => [k, v.prs])),
  ).toEqual({ "0-50 changed lines": 3, "51-500 changed lines": 1, "501+ changed lines": 1 });

  const waits = w.runs
    .filter((s) => inWeek(s.run.createdAt))
    .map((s) => WAIT[s.run.event as keyof typeof WAIT])
    .sort((a, b) => a - b);
  expect(r.runnerSlotWait!.overall, "RUNNER_SLOT_WAIT").toEqual({
    n: waits.length,
    mean: waits.reduce((a, b) => a + b, 0) / waits.length,
    median: (waits[4]! + waits[5]!) / 2,
    p90: waits[8]!,
    max: 600,
    unknown: 0,
    overFiveMinutes: {
      numerator: waits.filter((s) => s > 300).length,
      denominator: waits.length,
      percent: 50,
    },
  });

  expect(
    r.redMain!.incidents.map((i) => [i.run, i.timeToGreenSeconds, i.newlyObserved]),
    "INCIDENT_TIME_TO_GREEN",
  ).toEqual([[INCIDENT, (ms(INCIDENT_CLEARED) - ms(INCIDENT_OPENED)) / 1000, true]]);
  expect(r.redMain!.timeToGreenSeconds.median).toBe(5400);
  expect(r.families.failing, "FAILING_FAMILIES").toEqual([
    { family: "tests/ithaca-loom.test.ts", category: "unit", incidents: 1, runs: 1 },
  ]);
  expect(
    r.families.suspectedFlaky.map((f) => [f.family, f.suspicions, f.probes.passed, f.verdict]),
  ).toEqual([["tests/sirens-call.test.ts", 1, 1, "suspected-flake"]]);
  expect(r.families.firstMainFailedJobCategories).toEqual({ proof: 1 });
  expect(r.families.classifications).toEqual({ test: 1 });
  expect(r.localContention!.waits.ci, "LOCAL_CONTENTION").toEqual({
    n: 1,
    mean: 1800,
    median: 1800,
    p90: 1800,
  });
  expect(r.epochs!.map((e) => [e.id, e.kind, e.merges, e.firstMainGreen.percent])).toEqual([
    [sha(1), "proof-system", 5, 80],
  ]);

  const perDay = Array.from({ length: 7 }, (_, n) => iso(since + n * DAY).slice(0, 10)).map(
    (day) => ({
      day,
      runs: w.runs.filter((s) => s.run.createdAt.startsWith(day)).length,
      merges: PRS.filter((p) => p.merged.startsWith(day)).length,
    }),
  );
  expect(
    r.activity.map((d) => ({ day: d.day, runs: d.runAttempts, merges: d.merges })),
    "ACTIVITY_BY_DAY",
  ).toEqual(perDay);
  expect(r.coverage, "COMPLETE_COVERAGE").toMatchObject({
    complete: true,
    collectionHours: { expected: 168, covered: 168, missing: [], partialOnly: [] },
    failedAcquisitions: [],
    missingAttempts: [],
  });
  expect(r.coverage.unknowns.map((u) => u.field)).toEqual([
    "escapeClasses",
    "collisions",
    "mergeDemand",
    "reservation",
  ]);
  expect(r.gate.status).toBe("met");
  expect(r.detail!.throughput.prs.map((p) => p.number)).toEqual(merged.map((p) => p.number));
  expect(r.archive.head).toBe(
    git(clone, "ls-remote", "origin", "refs/heads/brain-ci-metrics").split(/\s/)[0]!,
  );
});

test("a missing collection hour is listed under coverage and never reads as zero activity", () => {
  const gap = "2026-07-10T05:00:00.000Z",
    r = report("daily", "2026-07-11T00:00:00.000Z", { gap });
  expect(r.coverage.collectionHours, "MISSING_HOUR_LISTED").toEqual({
    expected: 24,
    covered: 23,
    missing: [gap],
    partialOnly: [],
  });
  expect(r.coverage.complete).toBe(false);
  expect(r.activity, "MISSING_HOUR_NOT_ZERO").toEqual([
    {
      day: "2026-07-10",
      missingHours: 1,
      complete: false,
      runAttempts: null,
      merges: null,
      observedRunAttempts: 2,
      observedMerges: 1,
    },
  ]);
  expect(r.gate.conditions.firstMainGreen, "GAP_LEAVES_GATE_UNKNOWN").toMatchObject({
    status: "unknown",
  });
  const md = evidenceMarkdown(r);
  expect(md).toContain("- 2026-07-10T05:00Z");
  expect(md).toContain("| 2026-07-10 | unknown (2 observed) | unknown (1 observed) | 1 |");
  expect(md).toContain("**Coverage is incomplete**");
  expect(md).not.toMatch(/\| 2026-07-10 \| 0 \|/);
  expect(hourRanges([gap, "2026-07-10T06:00:00.000Z", "2026-07-10T09:00:00.000Z"])).toEqual([
    "2026-07-10T05:00Z–2026-07-10T07:00Z",
    "2026-07-10T09:00Z",
  ]);
});

test("an hour covered only by a partial collection is listed but is not a gap", () => {
  const w = world(),
    r = evidenceReport(
      {
        ...inputs(w),
        collections: [
          {
            ...w.collections[0]!,
            status: "partial",
            errors: [{ run: 0, attempt: 0, error: "budget" }],
          },
        ],
      },
      { cadence: "daily", until: "2026-07-11T00:00:00.000Z", now: NOW, epochSource: history(PRS) },
    );
  expect(r.coverage.collectionHours.missing).toEqual([]);
  expect(r.coverage.collectionHours.partialOnly).toHaveLength(24);
  expect(r.coverage.failedAcquisitions.map((f) => f.source)).toEqual(["collection hourly"]);
  expect(r.triggers.collectionGap).toBe(false);
});

test("the gate is met exactly when all three conditions hold, and names each failing condition", () => {
  const met = report("weekly", UNTIL);
  expect(met.gate, "GATE_MET").toMatchObject({ status: "met", failing: [] });
  expect(met.gate.conditions.firstMainGreen, "EIGHTY_PERCENT_IS_MET").toMatchObject({
    status: "met",
    numerator: 4,
    denominator: 5,
  });

  // All green, so only the epoch's age can fail.
  const young = report("weekly", UNTIL, {
    boundary: iso(ms(UNTIL) - 3 * DAY),
    prs: PRS.map((p) => ({ ...p, outcome: "success" })),
  });
  expect(young.gate, "EPOCH_TOO_YOUNG").toMatchObject({ status: "not met", failing: ["epoch"] });
  expect(young.gate.conditions.epoch.reason).toBe(`3.00 days in epoch ${sha(1)}, fewer than 7`);

  const red = report("weekly", UNTIL, {
    prs: PRS.map((p, n) => (n < 2 ? { ...p, outcome: "failure" } : p)),
  });
  expect(red.gate, "FIRST_MAIN_BELOW_EIGHTY").toMatchObject({
    status: "not met",
    failing: ["firstMainGreen"],
  });
  expect(red.gate.conditions.firstMainGreen.reason).toBe("2/5 first-main green (40.0%)");

  const unattributed = report("weekly", UNTIL, { events: [] });
  expect(unattributed.gate, "INCIDENT_UNATTRIBUTED").toMatchObject({
    status: "not met",
    failing: ["incidentsAttributed"],
  });
  expect(unattributed.gate.conditions.incidentsAttributed).toMatchObject({
    status: "not met",
    incidents: [INCIDENT],
    unattributed: [INCIDENT],
  });

  const unknown = report("weekly", UNTIL, { red: null });
  expect(unknown.gate, "NO_RED_MAIN_HISTORY_IS_NOT_MET").toMatchObject({
    status: "not met",
    failing: ["incidentsAttributed"],
  });
  expect(unknown.gate.conditions.incidentsAttributed.status).toBe("unknown");

  const noHistory = evidenceReport(inputs(world()), { cadence: "weekly", until: UNTIL, now: NOW });
  expect(noHistory.gate.failing, "NO_HISTORY_IS_NOT_MET").toEqual(["epoch", "firstMainGreen"]);
  expect(noHistory.gate.conditions.epoch).toMatchObject({
    status: "unknown",
    reason: "no proof-policy history was supplied",
  });
});

test("the digest's changed flag is true for each trigger and false otherwise", () => {
  const quiet = report("daily", "2026-07-13T00:00:00.000Z");
  expect([quiet.changed, quiet.triggers], "UNCHANGED_DAY").toEqual([
    false,
    { newIncidents: [], gateChanged: null, collectionGap: false },
  ]);

  const incidentDay = report("daily", "2026-07-11T00:00:00.000Z");
  expect([incidentDay.changed, incidentDay.triggers], "NEW_INCIDENT").toEqual([
    true,
    { newIncidents: [INCIDENT], gateChanged: null, collectionGap: false },
  ]);

  // The same incident, still open and observed again the next day, is not new.
  const again = [
    redMain("2026-07-05T00:00:00.000Z", []),
    redMain("2026-07-10T12:00:00.000Z", [incident(null)]),
    redMain("2026-07-11T12:00:00.000Z", [incident(null)]),
  ];
  const reobserved = report("daily", "2026-07-12T00:00:00.000Z", { red: again });
  expect(
    reobserved.redMain!.incidents.map((i) => [i.run, i.newlyObserved]),
    "REOBSERVED_NOT_NEW",
  ).toEqual([[INCIDENT, false]]);
  expect([reobserved.changed, reobserved.triggers], "REOBSERVED_INCIDENT_UNCHANGED").toEqual([
    false,
    { newIncidents: [], gateChanged: null, collectionGap: false },
  ]);

  const matured = report("daily", "2026-07-12T00:00:00.000Z", {
    boundary: "2026-07-04T12:00:00.000Z",
  });
  expect([matured.changed, matured.triggers], "GATE_CHANGE").toEqual([
    true,
    { newIncidents: [], gateChanged: { from: "not met", to: "met" }, collectionGap: false },
  ]);

  // Without main's history the gate is not met on either day, so the gap is the only trigger.
  const gap = evidenceReport(inputs(world({ gap: "2026-07-12T20:00:00.000Z" })), {
    cadence: "daily",
    until: "2026-07-13T00:00:00.000Z",
    now: NOW,
  });
  expect([gap.changed, gap.triggers], "COLLECTION_GAP").toEqual([
    true,
    { newIncidents: [], gateChanged: null, collectionGap: true },
  ]);
});

test("the CLI writes the stable digest files from the archive and refuses a window off the hour", async () => {
  const { root, clone } = await archived(world());
  const script = resolve(import.meta.dir, "../ci-evidence-report.ts"),
    out = join(root, "out");
  const cli = (...args: string[]) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        script,
        "--repo",
        repository,
        "--from-archive",
        "origin",
        "--out",
        out,
        ...args,
      ],
      { cwd: clone, stdout: "pipe", stderr: "pipe" },
    );
    return {
      code: child.exitCode,
      out: new TextDecoder().decode(child.stdout),
      err: new TextDecoder().decode(child.stderr),
    };
  };
  const daily = cli("--cadence", "daily", "--until", "2026-07-11T00:00:00Z", "--history", "main");
  expect(daily.code, daily.err).toBe(0);
  expect(JSON.parse(daily.out)).toMatchObject({ cadence: "daily", changed: true, gate: "not met" });
  const digest = JSON.parse(readFileSync(join(out, "digest.json"), "utf8"));
  expect(digest.triggers.newIncidents, "CLI_READS_ARCHIVE").toEqual([INCIDENT]);
  expect(digest.gate.conditions.epoch.status, "UNREADABLE_HISTORY_UNKNOWN").toBe("unknown");
  expect(readFileSync(join(out, "digest.md"), "utf8")).toStartWith(
    "# CI evidence digest, 2026-07-10\n",
  );
  const off = cli("--cadence", "weekly", "--until", "2026-07-11T00:30:00Z");
  expect(off.code, "OFF_HOUR_REFUSED").toBe(1);
  expect(off.err).toContain("A report window ends on a whole UTC hour");
});

test("only trusted read-only scheduled execution generates the reports", () => {
  const workflow = readFileSync(
    resolve(import.meta.dir, "../../.github/workflows/ci-evidence-report.yml"),
    "utf8",
  );
  expect(reportWorkflowProblems(workflow)).toEqual([]);
  const problem = (text: string) => reportWorkflowProblems(text);
  expect(
    problem(workflow.replace("      contents: read", "      contents: write")),
    "REPORT_JOB_READ_ONLY",
  ).toContain("ci-evidence-report.yml: the report job may only read contents");
  expect(
    problem(workflow.replace("      contents: read", "      contents: read\n      issues: write")),
  ).toContain("ci-evidence-report.yml: the report job may only read contents");
  expect(problem(workflow.replace("permissions: {}", "permissions:\n  contents: read"))).toContain(
    "ci-evidence-report.yml: workflow token must grant nothing",
  );
  expect(problem(workflow.replace("  schedule:", "  pull_request:\n  schedule:"))).toContain(
    "ci-evidence-report.yml: reports must use scheduled/manual trusted execution only",
  );
  expect(problem(workflow.replace("fetch-depth: 0", "fetch-depth: 1"))).toContain(
    "ci-evidence-report.yml: reports must check out trusted default-branch code with full history",
  );
  expect(problem(workflow.replace("retention-days: 90", "retention-days: 30"))).toContain(
    "ci-evidence-report.yml: the report artifacts must always be uploaded for 90 days",
  );
  expect(problem(workflow.replace('"37 3 * * *"', '"37 * * * *"'))).toContain(
    "ci-evidence-report.yml: reports must run once a day",
  );
  expect(
    problem(
      workflow.replace(
        "--from-archive origin --out tmp/ci-evidence\n          if",
        "--from-archive origin --out tmp/ci-evidence\n          bun install\n          if",
      ),
    ),
  ).toContain(
    "ci-evidence-report.yml: report scripts must not interpolate events or install dependencies",
  );
});

test("only the subscriber delivery job can write issue comments", () => {
  const workflow = readFileSync(
    resolve(import.meta.dir, "../../.github/workflows/ci-evidence-report.yml"),
    "utf8",
  );
  const { jobs } = Bun.YAML.parse(workflow) as {
    jobs: Record<string, { permissions: Record<string, string> }>;
  };
  expect(Object.keys(jobs).filter((name) => jobs[name]!.permissions.issues === "write")).toEqual([
    "deliver",
  ]);
  expect(reportWorkflowProblems(workflow.replace("issues: write", "issues: read"))).toContain(
    "ci-evidence-report.yml: only delivery may write issue comments after report generation",
  );
  expect(reportWorkflowProblems(workflow.replace("needs: report", "needs: other"))).not.toEqual([]);
});

test("escape evidence is an explicit audit of the exact attempt, never a mechanism inference", async () => {
  const { auditRows, collectObservations } = await import("../ci-observations");
  const data = inputs(world());
  const opts = { cadence: "weekly" as const, until: UNTIL, now: NOW };
  const missing = evidenceReport(data, opts).escapeClasses!;
  expect(missing).toHaveLength(1);
  expect(missing[0]).toMatchObject({ escape: "unknown", unknown: "no matching audit" });
  const main = missing[0]!.run;
  const link = `[${main}](https://github.com/${repository}/actions/runs/${main})`;
  const proof = `[345](https://github.com/${repository}/actions/runs/345)`;
  const rows = auditRows(
    repository,
    42,
    UNTIL,
    `| #42 | ${link} | ${proof} | no | yes | here | **inherited-red** — harness-change |
#43 receipt ${proof} | ${link} | no | full | here | unsupported`,
  );
  expect(rows).toMatchObject([
    { run: main, attempt: 1, escape: "inherited-red" },
    { run: 345, escape: "unknown", unknown: "unsupported class" },
  ]);
  data.operational.escapes = rows;
  expect(evidenceReport(data, opts).escapeClasses).toEqual([rows[0]!]);
  rows[0]!.attempt++;
  expect(evidenceReport(data, opts).escapeClasses).toEqual(missing);
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  dirs.push(dir);
  const calls: string[] = [];
  const api = {
    async json(path: string) {
      calls.push(path);
      throw new Error("not archived");
    },
    async log() {
      throw new Error("no logs");
    },
  };
  const problems = await collectObservations(api, "schlessera/brain-kit", dir, "hour");
  expect(calls).toHaveLength(3);
  expect(problems).toHaveLength(2);
  const capture = await Bun.file(join(dir, "collision-hour.json")).json();
  expect(capture.problem).toBe("inventory");
  data.operational.captures = [{ ...capture, at: "2026-07-12T03:00:00Z" }];
  expect(evidenceReport(data, opts).coverage.failedAcquisitions).toContainEqual(
    expect.objectContaining({ reason: "inventory" }),
  );
});

test("a later published escape audit follows the failed attempt across distant archive months", async () => {
  const { clone } = await archived(world());
  const audit = {
    version: 1,
    repository,
    at: "2026-09-28T10:00:00Z",
    run: 452,
    attempt: 1,
    escape: "bypassed-confirmation",
    unknown: null,
    evidence: `https://github.com/${repository}/issues/2934#issuecomment-42`,
  } as const;
  const publish = await publishBatch(new GitArchiveStore(clone), repository, {
    records: [
      { kind: "escape", row: audit },
      { kind: "escape", row: { ...audit, attempt: 2, escape: "inherited-red" } },
      { kind: "run", row: run(901, "push", sha(101), 52, audit.at, "success") },
    ],
    sources: [],
    refused: [],
  });
  expect(publish.refused).toEqual([]);
  const data = await archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
  expect(data.snapshots.some((s) => s.run.id === 901)).toBe(false);
  const r = evidenceReport(data, { cadence: "weekly", until: UNTIL, now: audit.at });
  expect(r.escapeClasses).toEqual([audit]);
  expect(evidenceMarkdown(r)).toContain(`[bypassed-confirmation](${audit.evidence})`);
});

test("weekly reports split repeated collision kinds from unknown comparisons and missing inventories", () => {
  const data = inputs(world());
  const capture = {
    version: 1 as const,
    repository,
    at: "2026-07-12T10:00:00Z",
    id: "hour1",
    graph: sha(10),
    heads: [41, 42, 43].map((number) => ({ number, head: sha(number), base: sha(10) })),
    pairs: [{ left: 41, right: 42, kind: "unknown" as const }],
    problem: "comparison" as const,
  };
  const weekly = () => evidenceReport(data, { cadence: "weekly", until: UNTIL, now: NOW });
  data.operational.captures = [capture];
  const unknown = weekly();
  expect(unknown.collisions).toMatchObject({
    captures: 1,
    partial: 1,
    pairs: 1,
    byKind: { textual: 0, path: 0, closure: 0, unknown: 1 },
  });
  expect(unknown.coverage.unknowns.some((u) => u.field === "collisions")).toBe(true);
  expect(evidenceMarkdown(unknown)).toContain("0 textual, 0 path, 0 closure, 1 unknown");
  data.operational.captures.push(
    ...["hour2", "hour3"].map((id) => ({
      ...capture,
      id,
      problem: null,
      pairs: [
        { left: 41, right: 42, kind: "closure" as const },
        { left: 41, right: 43, kind: "textual" as const },
        { left: 42, right: 43, kind: "path" as const },
      ],
    })),
  );
  const mixed = weekly();
  expect(mixed.collisions).toMatchObject({
    captures: 3,
    partial: 1,
    pairs: 7,
    byKind: { textual: 2, path: 2, closure: 2, unknown: 1 },
  });
  expect(evidenceMarkdown(mixed)).toContain("2 textual, 2 path, 2 closure, 1 unknown");
  data.operational.captures = [{ ...capture, heads: [], pairs: [], problem: "inventory" }];
  expect(weekly().coverage.unknowns.some((u) => u.field === "collisions")).toBe(true);
  data.operational.captures = [{ ...capture, heads: [], pairs: [], problem: null }];
  expect(weekly().coverage.unknowns.some((u) => u.field === "collisions")).toBe(false);
});

test("weekly demand distinguishes the dispatch pair, confirmed candidate and unavailable evidence", async () => {
  const { mergeRecorder } = await import("../ci-merge-events");
  const events: object[] = [];
  const recorder = mergeRecorder({
    env: {
      GITHUB_REPOSITORY: repository,
      PR: "45",
      DRY_RUN: "false",
      GITHUB_SHA: sha(11),
      HEAD_SHA: sha(12),
      GITHUB_RUN_ID: "21",
      GITHUB_RUN_ATTEMPT: "1",
    },
    out: (line) => events.push(JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length))),
    now: () => ms("2026-07-11T06:30:00Z"),
  });
  recorder.admitted();
  recorder.candidate({ head: sha(45), base: sha(44) });
  recorder.confirmation("base-advanced");
  recorder.finish(0);
  const pushed = mergeRecorder({
    env: {
      GITHUB_REPOSITORY: repository,
      PR: "44",
      DRY_RUN: "false",
      GITHUB_SHA: sha(43),
      HEAD_SHA: sha(44),
      GITHUB_RUN_ID: "22",
      GITHUB_RUN_ATTEMPT: "1",
    },
    out: (line) => events.push(JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length))),
    now: () => ms("2026-07-10T06:30:00Z"),
  });
  pushed.admitted();
  pushed.candidate({ head: sha(44), base: sha(43) });
  pushed.confirmation("unknown");
  pushed.finish(1);
  const { clone } = await archived(world({ events }));
  const loaded = await archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
  const options = { cadence: "weekly" as const, until: UNTIL, now: NOW, epochSource: history(PRS) };
  const r = evidenceReport(loaded, options);
  expect(r.mergeDemand![0]).toMatchObject({
    head: sha(12),
    base: sha(11),
    candidateHead: sha(45),
    candidateBase: sha(44),
    confirmation: "base-advanced",
    confirmationAt: "2026-07-11T06:30:00.000Z",
    outcome: "merged",
  });
  const md = evidenceMarkdown(r);
  expect(md).toContain(`dispatch head/base ${sha(12)}/${sha(11)}`);
  expect(md).toContain(`candidate head/base ${sha(45)}/${sha(44)}`);
  expect(r.mergeDemand![1]).toMatchObject({ confirmation: "unknown", outcome: "refused" });
  expect(r.coverage.unknowns.map((u) => u.field)).toContain("reconfirmation");
  const prior = run(430, "pull_request", sha(10), 44, "2026-07-10T05:30:00Z", "success");
  const job = prior.jobs[0]!;
  const step = {
    number: 1,
    name: "Validate requested candidate before product proof",
    conclusion: "success",
    seconds: 1,
  };
  const row = {
    ...prior,
    jobs: [{ ...job, name: "changeset", category: "changeset", steps: [step] }],
  };
  const batch = { records: [{ kind: "run" as const, row }], refused: [], sources: [] };
  const store = new GitArchiveStore(clone);
  expect((await publishBatch(store, repository, batch)).refused).toEqual([]);
  expect((await publishBatch(store, repository, batch)).refused).toEqual([]);
  const updated = await archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
  const late = evidenceReport(updated, options);
  expect(late.mergeDemand![1]).toMatchObject({ confirmation: "head-changed", outcome: "refused" });
  expect(late.mergeDemand).toHaveLength(2);
  expect(late.coverage.unknowns.map((u) => u.field)).not.toContain("reconfirmation");
  expect(evidenceMarkdown(late)).toContain("confirmation reason head-changed");
});

test("two valid escape ledgers preserve contradictory evidence for the same attempt", async () => {
  const { collectObservations } = await import("../ci-observations");
  const { directoryBatch } = await import("../ci-archive");
  const { DEFAULT_REPO } = await import("../lib/gh");
  const dir = mkdtempSync(join(tmpdir(), "ithaca-audit-"));
  dirs.push(dir);
  const api = {
    async json(path: string) {
      if (path.startsWith("pulls?")) return [];
      const id = Number(path.split("/").at(-1));
      const old = id === 6574310830;
      const body = Array.from({ length: old ? 49 : 25 }, (_, i) => {
        const run = i === 0 ? 452 : (old ? 1000 : 2000) + i;
        const link = `[${run}](https://github.com/${DEFAULT_REPO}/actions/runs/${run})`;
        return old
          ? `| #45 | ${link} | no | no | yes | ledger | **inherited-red** |`
          : `#45 ${link} | no | no | yes | ledger | selection-miss`;
      }).join("\n");
      return {
        id,
        created_at: UNTIL,
        updated_at: UNTIL,
        html_url: `https://github.com/${DEFAULT_REPO}/issues/2934#issuecomment-${id}`,
        body,
      };
    },
    async log() {
      throw new Error("no log requests");
    },
  };
  await collectObservations(api, DEFAULT_REPO, dir, "first");
  const problems = await collectObservations(api, DEFAULT_REPO, dir, "retry");
  const batch = await directoryBatch(dir, DEFAULT_REPO);
  expect(batch.refused).toEqual([]);
  const audits = batch.records.filter(({ kind }) => kind === "escape");
  expect(audits).toHaveLength(74);
  const matches = audits.filter(({ row }) => row.run === 452);
  expect(new Set(matches.map(({ row }) => row.evidence)).size).toBe(2);
  expect(problems).toEqual(["conflicting escape audits for run 452 attempt 1"]);
  const { clone } = await archived(world());
  const store = new GitArchiveStore(clone);
  const records = matches.map(({ kind, row }) => ({
    kind,
    row: { ...row, repository, evidence: row.evidence.replace(DEFAULT_REPO, repository) },
  }));
  for (const rows of [records, records.toReversed()])
    expect(
      (await publishBatch(store, repository, { records: rows, refused: [], sources: [] })).refused,
    ).toEqual([]);
  const loaded = await archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
  expect(loaded.operational.escapes).toHaveLength(2);
  const report = evidenceReport(loaded, { cadence: "weekly", until: UNTIL, now: NOW });
  expect(report.escapeClasses).toEqual([
    { run: 452, attempt: 1, escape: "unknown", unknown: "conflicting audits", evidence: null },
  ]);
  expect(evidenceMarkdown(report)).toContain("unknown (conflicting audits)");
});

test("weekly reports count published preemptions once in their window, never as interval ends", async () => {
  const { publishEvents } = await import("../ci-event-publish");
  const { throughputMarkdown } = await import("../ci-throughput");
  const at = "2026-07-12T10:00:00Z";
  const preemption = {
    ...wait("preempted-1", "preempted", at),
    reason: "other",
    orchestrator: "fleet-1",
  };
  const ended = { ...preemption, at: UNTIL, id: "after" };
  const { clone, root } = await archived(world({ events: [ended] }));
  const options = { cadence: "weekly" as const, until: UNTIL, now: NOW, epochSource: history(PRS) };
  const read = () => archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
  const empty = evidenceReport(await read(), options);
  expect(empty.localContention).toBeNull();
  const dir = join(root, "events");
  mkdirSync(dir);
  await Bun.write(join(dir, "event-preempted-1.json"), JSON.stringify(preemption));
  const publish = () => publishEvents({ root: clone, repository, dir });
  expect((await publish()).added).toBe(1);
  expect((await publish()).added).toBe(0);
  const data = await read();
  const observed = evidenceReport(data, options);
  expect(observed.localContention).toMatchObject({
    events: 1,
    preemptions: 1,
    unmatchedEvents: 0,
    completedWorkIntervals: 0,
    waits: {},
  });
  expect(observed.detail!.throughput.parallelism.preemptions).toBe(1);
  expect(observed.detail!.throughput.parallelism.recordedWorkers).toBeNull();
  expect(evidenceMarkdown(observed)).toContain("Published preemptions 1");
  expect(throughputMarkdown(observed.detail!.throughput)).toContain("Published preemptions 1");
  const start = wait("work", "work-started", "2026-07-12T09:00:00Z");
  const priorWait = wait("before", "wait-started", "2026-07-01T10:00:00Z");
  const mixed = report("weekly", UNTIL, {
    events: [preemption, preemption, start, ended, priorWait],
  });
  expect(mixed.localContention).toMatchObject({
    events: 2,
    preemptions: 1,
    completedWorkIntervals: 0,
    unmatchedEvents: 1,
  });
  const absent = report("weekly", UNTIL, { events: [start, ended] });
  expect(absent.localContention!.preemptions).toBeNull();
  expect(absent.detail!.throughput.parallelism.preemptions).toBeNull();
  expect(evidenceMarkdown(absent)).toContain("Published preemptions unknown");
});

test("a comparison limit stays unknown without failing coverage, and a real capture failure is still one failure", () => {
  const data = inputs(world());
  const capture = {
    version: 1 as const,
    repository,
    at: "2026-07-12T10:00:00Z",
    id: "hour1",
    graph: sha(10),
    comparison: "limited" as const,
    heads: [41, 42].map((number) => ({ number, head: sha(number), base: sha(10) })),
    pairs: [{ left: 41, right: 42, kind: "unknown" as const }],
    problem: null,
  };
  const weekly = () => evidenceReport(data, { cadence: "weekly", until: UNTIL, now: NOW });
  const before = weekly().coverage;
  data.operational.captures = [
    capture,
    { ...capture, id: "hour2" },
    { ...capture, id: "hour3", problem: "truncated" },
  ];
  const limited = weekly();
  expect(limited.coverage.failedAcquisitions, "LIMIT_IS_NOT_A_FAILURE").toEqual(
    before.failedAcquisitions,
  );
  expect(limited.coverage.complete).toBe(before.complete);
  expect(limited.collisions).toMatchObject({ captures: 3, partial: 1, byKind: { unknown: 3 } });
  expect(limited.coverage.unknowns).toContainEqual({
    field: "collisions",
    reason: "1 partial or failed captures, 3 unknown comparisons",
  });
  data.operational.captures.push(
    { ...capture, id: "hour4", problem: "graph" as never },
    { ...capture, id: "hour5", problem: "comparison" as never },
  );
  expect(
    weekly()
      .coverage.failedAcquisitions.filter((f) => f.source.startsWith("collision"))
      .map((f) => [f.source, f.reason]),
  ).toEqual([
    ["collision capture hour4", "graph"],
    ["collision capture hour5", "comparison"],
  ]);
});

test("one acquisition gap is one failure however many hours repeat it, and none once later evidence closes it", async () => {
  const { validateMergeEvent } = await import("../ci-merge-events");
  const data = inputs(world());
  const weekly = () => evidenceReport(data, { cadence: "weekly", until: UNTIL, now: NOW });
  const before = weekly();
  expect(before.coverage.failedAcquisitions).toEqual([]);
  // Hourly collections, each re-reading a two-day window.
  const end = ms("2026-07-12T00:00:00Z");
  const hourly = (hour: number, observationProblems: string[] | undefined) => ({
    ...collection(
      `hour-${hour}`,
      iso(end + hour * 3600000 - 2 * DAY),
      iso(end + hour * 3600000),
      [],
    ),
    collectedAt: iso(end + hour * 3600000),
    observationProblems,
  });
  const failures = (rows: object[], events: object[] = []) => {
    const saved = [data.collections, data.operational.events] as const;
    data.collections = [...saved[0], ...rows];
    data.operational.events = [...saved[1], ...events] as typeof data.operational.events;
    const { failedAcquisitions } = weekly().coverage;
    [data.collections, data.operational.events] = saved;
    return failedAcquisitions.map((f) => [f.at, f.reason]);
  };
  const lost = "merge-601-1 evidence unavailable";
  const repeated = Array.from({ length: 10 }, (_, hour) => hourly(hour, [lost]));
  expect(failures(repeated.toReversed()), "ONE_GAP_ONCE").toEqual([[iso(end), lost]]);
  expect(failures([...repeated, hourly(11, ["merge-602-1 evidence unavailable"])])).toHaveLength(2);

  // A deferred or transient log read closes when any attempt evidence is archived.
  const event = (request: string, phase: string, reason: string) => {
    const none = phase === "requested" || phase === "unadmitted";
    return validateMergeEvent({
      version: 2,
      id: `${request}-${phase}${none ? "-unknown" : ""}`,
      repository,
      kind: "merge",
      at: iso(end),
      pr: 45,
      merge: {
        request,
        phase,
        reason,
        dryRun: false,
        head: none ? null : sha(1),
        base: sha(2),
        candidateHead: null,
        candidateBase: null,
      },
    });
  };
  const requested = event("merge-601-1", "requested", "dispatch");
  expect(failures(repeated, [requested]), "REQUEST_IS_NOT_RECOVERY").toHaveLength(1);
  expect(
    failures(repeated, [requested, event("merge-601-1", "outcome", "refused")]),
    "ATTEMPT_RECOVERED",
  ).toEqual([]);
  expect(failures(repeated, [event("merge-602-1", "outcome", "refused")])).toHaveLength(1);

  // Both audits are re-read whole, so a later clean observation closes the gap.
  const audit = "escape audit 8139903519 unavailable or incomplete";
  expect(failures([hourly(1, [audit]), hourly(2, [audit])])).toHaveLength(1);
  expect(failures([hourly(1, [audit]), hourly(2, [])]), "AUDIT_RECOVERED").toEqual([]);
  expect(failures([hourly(1, []), hourly(2, [audit])]), "EARLIER_IS_NOT_RECOVERY").toHaveLength(1);
  expect(
    failures([hourly(1, [audit]), hourly(2, undefined)]),
    "UNOBSERVED_IS_NOT_RECOVERY",
  ).toHaveLength(1);
  expect(
    failures([hourly(1, [audit]), { ...hourly(2, []), status: "collecting" }]).map((f) => f[1]),
    "INTERRUPTED_IS_NOT_RECOVERY",
  ).toEqual(["status collecting", audit]);

  // A lost dispatch listing closes only when healthy listings cover its whole window.
  const inventory = "merge workflow inventory unavailable";
  expect(failures([hourly(1, [inventory]), hourly(2, [])]), "UNCOVERED_HOUR").toHaveLength(1);
  expect(
    failures([hourly(0, []), hourly(1, [inventory]), hourly(2, [])]),
    "LISTING_RECOVERED",
  ).toEqual([]);
  expect(
    failures([hourly(0, []), hourly(1, ["partial merge inventory"]), hourly(2, [inventory])]),
  ).toHaveLength(2);
});

test("an audited class revised in place is appended and supersedes the old one in later reports", async () => {
  const { collectObservations } = await import("../ci-observations");
  const { directoryBatch } = await import("../ci-archive");
  const { DEFAULT_REPO } = await import("../lib/gh");
  const base = mkdtempSync(join(tmpdir(), "ithaca-revision-"));
  dirs.push(base);
  let label = "unknown",
    updated = "2026-07-10T10:00:00Z";
  const api = {
    async json(path: string) {
      if (path.startsWith("pulls?")) return [];
      const id = Number(path.split("/").at(-1));
      const old = id === 6574310830;
      const body = Array.from({ length: old ? 49 : 25 }, (_, i) => {
        const run = i === 0 && old ? 452 : (old ? 1000 : 2000) + i;
        return `#45 [${run}](https://github.com/${DEFAULT_REPO}/actions/runs/${run}) | no | no | yes | ledger | ${run === 452 ? label : "inherited-red"}`;
      }).join("\n");
      return {
        id,
        created_at: "2026-07-10T10:00:00Z",
        updated_at: old ? updated : "2026-07-10T10:00:00Z",
        html_url: `https://github.com/${DEFAULT_REPO}/issues/2934#issuecomment-${id}`,
        body,
      };
    },
    async log() {
      throw new Error("no log requests");
    },
  };
  const { clone } = await archived(world());
  const store = new GitArchiveStore(clone);
  let hour = 0;
  /** One hourly collection and its daily compaction. */
  const cycle = async () => {
    const dir = join(base, String(hour++));
    mkdirSync(dir);
    expect(await collectObservations(api, DEFAULT_REPO, dir, `hour${hour}`)).toEqual([]);
    const batch = await directoryBatch(dir, DEFAULT_REPO);
    expect(batch.refused).toEqual([]);
    const records = batch.records
      .filter(({ kind }) => kind === "escape")
      .map(({ kind, row }) => ({
        kind,
        row: { ...row, repository, evidence: row.evidence.replace(DEFAULT_REPO, repository) },
      }));
    return publishBatch(store, repository, { records, refused: [], sources: [] });
  };
  const read = async () => {
    const loaded = await archiveInputs("origin", repository, archiveSince(UNTIL), UNTIL, clone);
    return {
      rows: loaded.operational.escapes!.filter((e) => e.run === 452),
      classes: evidenceReport(loaded, { cadence: "weekly", until: UNTIL, now: NOW }).escapeClasses!,
    };
  };
  expect((await cycle()).refused).toEqual([]);
  const first = await read();
  expect(first.classes).toMatchObject([{ run: 452, escape: "unknown" }]);
  expect((await cycle()).committed, "UNCHANGED_LEDGER").toBe(false);

  label = "selection-miss";
  updated = "2026-07-11T10:00:00Z";
  for (const day of [1, 2]) {
    const compacted = await cycle();
    expect(compacted.refused, `REVISION_IS_ARCHIVED_${day}`).toEqual([]);
    expect(compacted.committed).toBe(day === 1);
  }
  const revised = await read();
  expect(revised.rows, "FIRST_OBSERVATION_IS_KEPT").toHaveLength(2);
  expect(revised.rows).toContainEqual(first.rows[0]!);
  expect(revised.classes, "NEWEST_REVISION_DECIDES").toMatchObject([
    { run: 452, escape: "selection-miss", unknown: null },
  ]);

  // Two edits inside one second cannot be ordered: both are kept and neither is chosen.
  label = "harness-change";
  expect((await cycle()).refused).toEqual([]);
  expect((await read()).classes).toMatchObject([
    { escape: "unknown", unknown: "conflicting audits" },
  ]);
  updated = "2026-07-11T10:00:01Z";
  expect((await cycle()).refused).toEqual([]);
  expect((await read()).classes).toMatchObject([{ escape: "harness-change" }]);
});

const PRIVATE = "Penelope wove this by night";
/** The same record as an earlier writer could have stored it: outside its closed schema. */
const outside = <T extends object>(row: T) => ({ ...row, note: PRIVATE });
/**
 * Reports from an archive whose stored rows are exactly the world's, plus
 * `extra` rows. Only the intake screen is bypassed: reading is the real path.
 */
async function stored(f: Fixture, extra: [ArchiveKind, object][] = [], without: object[] = []) {
  const w = world(f),
    { clone } = await archived({ ...w, runs: [], pulls: [], red: [], events: [] }),
    store = new GitArchiveStore(clone);
  const kept = (rows: object[]) =>
    rows.filter((r) => !without.some((x) => JSON.stringify(x) === JSON.stringify(r)));
  const files = new Map<string, object[]>();
  const put = (kind: ArchiveKind, row: any) => {
    const at: string | undefined = {
      run: row.run?.createdAt,
      pull: row.closedAt,
      event: row.at,
      escape: row.at,
      "red-main": row.collectedAt,
      reservations: row.collectedAt,
    }[kind as string];
    const [month, day] = [at!.slice(0, 7), at!.slice(8, 10)];
    const path = kind === "run" ? `${month}/run/${day}.json` : `${month}/${kind}.json`;
    files.set(path, [...(files.get(path) ?? []), row]);
  };
  for (const r of kept(w.runs)) put("run", r);
  for (const r of kept(w.pulls)) put("pull", r);
  for (const r of kept(w.red)) put("red-main", r);
  for (const r of kept(w.events)) put("event", r);
  for (const [kind, row] of extra) put(kind, row);
  const lines = (rows: object[]) => `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`;
  await store.commit(
    await store.read(),
    new Map([...files].map(([path, rows]) => [path, lines(rows)])),
    "an earlier writer",
  );
  return async (cadence: Cadence = "weekly", until = UNTIL) => {
    const data = await archiveInputs("origin", repository, archiveSince(until), until, clone);
    return evidenceReport(data, {
      cadence,
      until,
      now: NOW,
      epochSource: history(f.prs ?? PRS, f.boundary),
    });
  };
}
const EARLY = redMain("2026-07-08T12:00:00.000Z", []),
  OPEN = redMain("2026-07-12T12:00:00.000Z", [incident(null)]);
const conditions = (r: Awaited<ReturnType<Awaited<ReturnType<typeof stored>>>>) =>
  r.gate.conditions;

test("a refused red-main record cannot turn an unmet gate met, today or yesterday", async () => {
  const f = { events: [], red: [EARLY, OPEN] };
  const before = await (await stored(f))("daily");
  expect(before.gate.status).toBe("not met");

  const read = await stored(f, [["red-main", outside(OPEN)]], [OPEN]);
  const after = await read("daily");
  expect(after.gate, "LOST_INCIDENT_IS_NOT_MET").toMatchObject({
    status: "not met",
    failing: ["incidentsAttributed"],
  });
  expect(conditions(after).incidentsAttributed).toMatchObject({
    status: "unknown",
    reason: "1 refused red-main records may hold or change an incident",
  });
  // The day after, the same record belongs to the previous gate too, so no false change is posted.
  const next = await read("daily", "2026-07-14T00:00:00.000Z");
  expect(next.triggers.gateChanged, "PREVIOUS_GATE_READS_IT_TOO").toBeNull();
  for (const text of [JSON.stringify(after), evidenceMarkdown(after)])
    expect(text, "NO_CONTENT_IN_A_REPORT").not.toMatch(/Penelope|wove/);
  expect(after.coverage.refusedRecords).toEqual([
    { kind: "red-main", at: OPEN.collectedAt, reason: "red-main has an unlisted field" },
  ]);
});

test("a refused red-main record from outside the window counts only while no history spans it", async () => {
  const old = outside(redMain("2026-07-04T12:00:00.000Z", [incident(null)]));
  const spanned = [
    { ...EARLY, since: "2026-07-04T00:00:00.000Z" },
    { ...redMain("2026-07-13T00:00:00.000Z", []), since: EARLY.collectedAt },
  ];
  const whole = await (await stored({ red: spanned }, [["red-main", old]]))();
  expect(conditions(whole).incidentsAttributed.status, "SPANNED_WINDOW_IS_KNOWN").toBe("met");
  expect(whole.coverage.refusedRecords).toHaveLength(1);

  const broken = await (
    await stored({ red: [spanned[0]!, { ...spanned[1]!, since: "2026-07-09T00:00:00.000Z" }] }, [
      ["red-main", old],
    ])
  )();
  expect(conditions(broken).incidentsAttributed.status, "BREAK_IS_UNKNOWN").toBe("unknown");
  // The failed read ends after the window, so only its missing span can count.
  const unread = {
    ...redMain("2026-07-13T01:00:00.000Z", []),
    since: EARLY.collectedAt,
    sourceHead: null,
    error: "read failed",
  };
  const failed = await (await stored({ red: [spanned[0]!, unread] }, [["red-main", old]]))();
  expect(conditions(failed).incidentsAttributed.status, "FAILED_READ_SPANS_NOTHING").toBe(
    "unknown",
  );
});

test("refused main runs leave first-main green unknown, never greener", async () => {
  const prs = PRS.map((p, n) => (n < 3 ? { ...p, outcome: "failure" as const } : p)).map((p, n) =>
    n === 4 ? { ...p, outcome: "success" as const } : p,
  );
  const failed = world({ prs }).runs.filter((r) => r.run.conclusion === "failure");
  expect(conditions(await (await stored({ prs }))()).firstMainGreen).toMatchObject({
    status: "not met",
    numerator: 2,
    denominator: 5,
  });
  const bad = failed.map((r) => ["run", outside(r)] as [ArchiveKind, object]);
  const lost = conditions(await (await stored({ prs }, bad, failed))()).firstMainGreen;
  expect(lost, "TWO_OF_TWO_IS_NOT_GREEN").toMatchObject({
    status: "unknown",
    numerator: 2,
    denominator: 2,
    reason: "3 refused archive records may hold a delivery or its first main run",
  });
  // The hourly collection archived each run again, so the bad copies hide nothing.
  const replaced = conditions(await (await stored({ prs }, bad))()).firstMainGreen;
  expect(replaced, "GOOD_COPY_RESTORES_THE_GATE").toMatchObject({
    status: "not met",
    denominator: 5,
  });
  // A bad run far from the window cannot be a first main run of one of its deliveries.
  const missing = failed.slice(0, 1),
    distant = outside(run(777, "push", sha(77), 7, "2026-07-01T09:00:00.000Z", "failure"));
  const far = conditions(await (await stored({ prs }, [["run", distant]], missing))());
  expect(far.firstMainGreen, "DISTANT_RUN_IS_IRRELEVANT").toMatchObject({
    status: "not met",
    numerator: 2,
    denominator: 4,
  });
});

test("a refused pull counts while a squash on main has no archived delivery", async () => {
  const [lost] = world().pulls.slice(-1);
  const hidden = conditions(await (await stored({}, [["pull", outside(lost!)]], [lost!]))());
  expect(hidden.firstMainGreen, "HIDDEN_DELIVERY_IS_UNKNOWN").toMatchObject({
    status: "unknown",
    numerator: 4,
    denominator: 4,
  });
  const replaced = conditions(await (await stored({}, [["pull", outside(lost!)]]))());
  expect(replaced.firstMainGreen, "GOOD_PULL_RESTORES_THE_GATE").toMatchObject({
    status: "met",
    denominator: 5,
  });
});

test("a refused event counts only while an incident lacks its classification", async () => {
  const bad: [ArchiveKind, object] = ["event", outside({ ...classified, id: "classified-again" })];
  const unknown = conditions(await (await stored({ events: [] }, [bad]))()).incidentsAttributed;
  expect(unknown, "LOST_CLASSIFICATION_IS_UNKNOWN").toMatchObject({
    status: "unknown",
    unattributed: [INCIDENT],
  });
  expect(unknown.reason).toContain("1 refused event records may hold one");
  const attributed = conditions(await (await stored({}, [bad]))()).incidentsAttributed;
  expect(attributed.status, "ATTRIBUTED_STAYS_MET").toBe("met");
  const before = outside({ ...classified, id: "too-early", at: "2026-07-09T12:00:00.000Z" });
  const early = conditions(await (await stored({ events: [] }, [["event", before]]))());
  expect(early.incidentsAttributed.status, "EARLIER_EVENT_CANNOT_CLASSIFY").toBe("not met");
});

test("a refused reservation history leaves an unmatched merge path unknown", async () => {
  const leases = {
    version: 1,
    repository,
    collectedAt: "2026-07-11T12:00:00.000Z",
    sourceRef: "refs/heads/brain-integration-reservation",
    sourceHead: sha(7),
    leases: [],
  };
  const paths = async (extra: [ArchiveKind, object][]) =>
    (await (await stored({}, extra))()).throughput.mergePaths;
  expect(await paths([["reservations", leases]])).toMatchObject({ unrecorded: 5, unknown: 0 });
  const bad = outside({ ...leases, collectedAt: "2026-07-11T13:00:00.000Z" });
  expect(
    await paths([
      ["reservations", leases],
      ["reservations", bad],
    ]),
    "REFUSED_LEASES_ARE_UNKNOWN",
  ).toMatchObject({ unrecorded: 0, unknown: 5 });
});

test("a refused escape audit leaves that attempt's class unknown and no other", async () => {
  const audit = {
    version: 1,
    repository,
    at: "2026-07-11T10:00:00Z",
    run: 452,
    attempt: 1,
    escape: "bypassed-confirmation",
    unknown: null,
    evidence: `https://github.com/${repository}/issues/2934#issuecomment-42`,
  };
  const classes = async (bad: object) =>
    await (
      await stored({}, [
        ["escape", audit],
        ["escape", outside(bad)],
      ])
    )();
  const revised = await classes({ ...audit, at: "2026-07-11T11:00:00Z" });
  expect(revised.escapeClasses, "REFUSED_REVISION_IS_UNKNOWN").toEqual([
    { run: 452, attempt: 1, escape: "unknown", unknown: "refused audit", evidence: null },
  ]);
  expect(Object.keys(revised.coverage.refusedRecords[0]!), "RUN_STAYS_INTERNAL").toEqual([
    "kind",
    "at",
    "reason",
  ]);
  const other = await classes({ ...audit, run: 999, at: "2026-07-11T11:00:00Z" });
  expect(other.escapeClasses, "ANOTHER_RUN_STAYS_KNOWN").toEqual([audit] as never);
  const unnamed = await classes({ ...audit, run: PRIVATE, at: "2026-07-11T11:00:00Z" });
  expect(unnamed.escapeClasses![0], "UNNAMED_RUN_IS_UNKNOWN").toMatchObject({ escape: "unknown" });
});

test("two accepted records that contradict each other still stop the report", async () => {
  const moved = { ...incident(null), opened: ms(INCIDENT_OPENED) + 1 };
  const red = await stored({
    red: [OPEN, { ...redMain("2026-07-12T13:00:00.000Z", [moved]) }],
  });
  await expect(red(), "RED_MAIN_CONTRADICTION_STOPS").rejects.toThrow(
    "Conflicting red-main history",
  );
  const lease = (pr: number, hour: number) => ({
    version: 1,
    repository,
    collectedAt: `2026-07-11T${hour}:00:00.000Z`,
    sourceRef: "refs/heads/brain-integration-reservation",
    sourceHead: sha(7),
    leases: [
      {
        id: "b".repeat(32),
        pr,
        head: sha(10),
        base: sha(11),
        acquired: ms("2026-07-11T11:00:00.000Z"),
        expires: ms("2026-07-11T11:05:00.000Z"),
        cap: ms("2026-07-11T11:30:00.000Z"),
        endedAt: null,
        ending: "expiry-inferred",
        sources: [sha(7)],
      },
    ],
  });
  const leases = await stored({}, [
    ["reservations", lease(42, 12)],
    ["reservations", lease(43, 13)],
  ]);
  await expect(leases(), "LEASE_CONTRADICTION_STOPS").rejects.toThrow("Conflicting lease history");
});

import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeJob, type TimingSnapshot } from "../ci-timings";

const repository = "odysseus/chronicle";
function fixture(config: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "ci-timing-collection-"));
  const out = join(dir, "archive"),
    calls = join(dir, "calls");
  const ghFixture = fileURLToPath(
    new URL("../../tests/fixtures/ci-timings-gh.ts", import.meta.url),
  );
  writeFileSync(join(dir, "gh"), `#!${process.execPath}\nimport ${JSON.stringify(ghFixture)};\n`, {
    mode: 0o755,
  });
  writeFileSync(
    join(dir, "git"),
    `#!${process.execPath}\nconsole.error("Reservation ref unavailable"); process.exit(1);\n`,
    { mode: 0o755 },
  );
  symlinkSync(Bun.which("unzip")!, join(dir, "unzip"));
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const invoke = (args: readonly string[] = []) =>
    Bun.spawnSync(
      [
        process.execPath,
        process.env.TIMING_FIXTURE_COLLECTOR ?? "scripts/ci-timings.ts",
        "collect",
        "--repo",
        repository,
        "--since",
        "2026-07-12T00:00:00Z",
        "--out",
        out,
        ...args,
      ],
      {
        env: {
          ...process.env,
          PATH: dir,
          TIMING_FIXTURE: join(dir, "config.json"),
          TIMING_CALLS: calls,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30000,
      },
    );
  return {
    dir,
    out,
    invoke,
    seed: (files: Record<string, unknown>) => {
      const source = join(dir, "seed");
      mkdirSync(source);
      for (const [name, value] of Object.entries(files))
        writeFileSync(join(source, name), JSON.stringify(value));
      const zip = join(dir, "seed.zip");
      const child = Bun.spawnSync([Bun.which("zip")!, "-q", zip, ...Object.keys(files)], {
        cwd: source,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).toBe(0);
      writeFileSync(join(dir, "config.json"), JSON.stringify({ ...config, seedZip: zip }));
    },
    calls: () => readFileSync(calls, "utf8").trim().split("\n"),
    json: (file: string) => JSON.parse(readFileSync(join(out, file), "utf8")),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("native collector stops at the hard request budget and archives the gap with exit zero", () => {
  const f = fixture({ count: 250 });
  try {
    const child = f.invoke();
    expect(f.calls()).toHaveLength(200);
    expect(child.exitCode).toBe(0);
    const collection = f.json("collection.json"),
      report = f.json("summary.json");
    expect(collection.requestBudget.requests).toBe(200);
    expect(collection.requestBudget.stopped).toContain("request limit");
    expect(collection.status).toBe("partial");
    expect(report.collectionCoverage.missingAttempts.length).toBeGreaterThan(0);
    expect(report.collectionCoverage.scopes[0].requestBudget.stopped).toContain("request limit");
    expect(f.calls().filter((p) => p.includes("/logs"))).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test.each([
  { remaining: 503, calls: 4 },
  { remaining: 500, calls: 1 },
  { remaining: 1000, quotaDropAt: 2, calls: 2 },
])("native collector preserves the quota reserve: %j", (config) => {
  const f = fixture(config);
  try {
    const child = f.invoke();
    expect(f.calls()).toHaveLength(config.calls);
    expect(child.exitCode).toBe(0);
    expect(f.json("collection.json").requestBudget.remaining).toBe(500);
    expect(f.json("collection.json").requestBudget.stopped).toContain("quota reserve 500");
    expect(f.json("collection.json").status).toBe("partial");
    expect(readFileSync(join(f.out, "summary.md"), "utf8")).toContain("budget stops: 1");
  } finally {
    f.cleanup();
  }
});

test.each([{ rateLimitAt: 2 }, { badQuota: true }])(
  "native collector stops without retry when quota is unavailable: %j",
  (config) => {
    const f = fixture(config);
    try {
      const child = f.invoke();
      expect(f.calls()).toHaveLength(config.rateLimitAt ?? 1);
      expect(child.exitCode).toBe(0);
      expect(f.json("collection.json").requestBudget.stopped).toMatch(
        /quota unavailable|rate limit response/,
      );
      expect(f.json("collection.json").status).toBe("partial");
    } finally {
      f.cleanup();
    }
  },
);

test.each([
  { count: 1, args: ["--resources", "--request-budget", "4"], limit: 4 },
  { count: 1, pullCount: 3, args: ["--request-budget", "7"], limit: 7 },
])("logs and lifecycle requests share the collection budget: %j", (config) => {
  const f = fixture(config);
  try {
    const child = f.invoke(config.args);
    expect(f.calls()).toHaveLength(config.limit);
    expect(child.exitCode).toBe(0);
    expect(f.json("collection.json").requestBudget.requests).toBe(config.limit);
    expect(f.json("collection.json").status).toBe("partial");
    expect(f.calls().filter((p) => p.includes("pulls?state="))).toHaveLength(
      config.pullCount ? 1 : 0,
    );
    expect(f.calls().filter((p) => p.includes("/logs"))).toEqual([]);
  } finally {
    f.cleanup();
  }
});

function seededSnapshot(id: number): TimingSnapshot {
  const started = "2026-07-12T10:00:00Z";
  return {
    version: 1,
    repository,
    collectedAt: "2026-07-12T11:00:00Z",
    problems: [],
    run: {
      id,
      attempt: 1,
      head: "a".repeat(40),
      workflow: "CI",
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      createdAt: started,
      startedAt: started,
      status: "completed",
      conclusion: "success",
      prs: [42],
      attribution: "run payload",
    },
    jobs: [
      normalizeJob({
        id: id * 10 + 1,
        run_id: id,
        name: "unit",
        status: "completed",
        conclusion: "success",
        started_at: started,
        completed_at: "2026-07-12T10:01:00Z",
        steps: [
          {
            name: "Unit proof",
            number: 1,
            status: "completed",
            conclusion: "success",
            started_at: started,
          },
        ],
      }),
    ],
  };
}

test("scheduled seeded collection fetches only new, incomplete and rerun attempts and reuses merged lifecycle data", () => {
  const f = fixture({ count: 3, rerun: true, pullCount: 1, headerlessDownloads: true });
  const complete = seededSnapshot(12);
  complete.version = 2;
  complete.jobs[0]!.createdAt = complete.jobs[0]!.startedAt;
  const incomplete = seededSnapshot(13);
  incomplete.jobs = [];
  incomplete.problems = ["jobs unavailable"];
  const old = seededSnapshot(15);
  old.run.createdAt = "2026-07-04T10:00:00Z";
  try {
    f.seed({
      "run-12-attempt-1.json": complete,
      "run-13-attempt-1.json": incomplete,
      "run-15-attempt-1.json": old,
      // A red-main coordinator observation (#2953) is carried forward so its log is never fetched twice.
      "coordinator-900-attempt-1.json": {
        version: 1,
        repository,
        collectedAt: "2026-07-12T11:00:00Z",
        run: 900,
        attempt: 1,
        createdAt: "2026-07-12T10:05:00Z",
        conclusion: "success",
        cancelled: [12],
        problem: null,
      },
      "pull-42.json": {
        version: 1,
        repository,
        number: 42,
        collectedAt: "2026-07-12T11:00:00Z",
        head: "a".repeat(40),
        merge: "b".repeat(40),
        createdAt: "2026-07-12T10:00:00Z",
        mergedAt: "2026-07-12T10:01:00Z",
        closedAt: "2026-07-12T10:01:00Z",
        baseBranch: "main",
        changedFiles: 1,
        additions: 1,
        deletions: 0,
        problems: [],
        timeline: [],
      },
    });
    const child = f.invoke([
      "--seed",
      "main",
      "--request-budget",
      "200",
      "--reserve",
      "500",
      "--red-main",
    ]);
    expect(new TextDecoder().decode(child.stderr)).toBe("");
    expect(child.exitCode).toBe(0);
    expect(
      f
        .calls()
        .filter((p) => p.includes("/jobs?"))
        .sort(),
    ).toEqual([
      "repos/odysseus/chronicle/actions/runs/12/attempts/2/jobs?per_page=100&page=1",
      "repos/odysseus/chronicle/actions/runs/13/attempts/1/jobs?per_page=100&page=1",
      "repos/odysseus/chronicle/actions/runs/14/attempts/1/jobs?per_page=100&page=1",
    ]);
    expect(f.calls().filter((p) => p.includes("pulls?state="))).toHaveLength(1);
    expect(f.calls().some((p) => p.endsWith("pulls/42"))).toBe(false);
    expect(f.calls()).toHaveLength(10);
    expect(f.json("collection.json").seed, "COORDINATOR_OBSERVATION_SEEDED").toEqual({
      run: 99,
      artifact: 77,
      snapshots: 2,
      pulls: 1,
      coordinator: 1,
      error: null,
    });
    expect(f.json("coordinator-900-attempt-1.json").cancelled).toEqual([12]);
    // The red-main ref is unreachable here: red-main evidence is an explicit gap, not a quiet main.
    expect(f.json("red-main.json").error).toContain("Red-main history unavailable");
    expect(f.json("summary.json").redMain.acquisition.complete, "RED_MAIN_GAP_REPORTED").toBe(
      false,
    );
    expect(f.json("summary.json").coverage.runAttempts).toBe(4);
    expect(f.json("summary.json").coverage.incompleteAttempts).toBe(0);
    expect(f.json("summary.json").throughput.reservation).toBeNull();
    expect(existsSync(join(f.out, "run-15-attempt-1.json"))).toBe(false);
    const warm = f.invoke(["--seed", "main", "--request-budget", "200", "--reserve", "500"]);
    expect(warm.exitCode).toBe(0);
    expect(f.calls().slice(10)).toHaveLength(7);
    expect(
      f
        .calls()
        .slice(10)
        .some((p) => p.includes("/jobs?") || p.includes("/logs")),
    ).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("a seeded record outside its schema is left out alone and collected again, and relayed text is reduced", () => {
  const f = fixture({ count: 2, headerlessDownloads: true });
  const named = { ...seededSnapshot(12), author: "Odysseus of Ithaca" };
  const relayed = seededSnapshot(13);
  relayed.jobs[0]!.resourceProblem =
    "Error: GitHub evidence unavailable (actions/jobs/131/logs): proxy.ithaca.example refused Odysseus (HTTP 502)";
  try {
    f.seed({ "run-12-attempt-1.json": named, "run-13-attempt-1.json": relayed });
    const child = f.invoke(["--seed", "main", "--request-budget", "200", "--reserve", "500"]);
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(f.json("collection.json").seed, "REFUSED_SEED_IS_VISIBLE").toMatchObject({
      snapshots: 1,
      error: "Error: Seed records refused",
    });
    expect(
      f
        .calls()
        .filter((p) => p.includes("/jobs?"))
        .map((p) => /runs\/(\d+)/.exec(p)![1]),
      "ONLY_THE_REFUSED_RECORD_IS_COLLECTED_AGAIN",
    ).toEqual(["12"]);
    expect(f.json("run-12-attempt-1.json").author).toBeUndefined();
    expect(f.json("run-13-attempt-1.json").jobs[0].resourceProblem, "RELAYED_TEXT_REDUCED").toBe(
      "Error: GitHub evidence unavailable (actions/jobs/131/logs): gh: HTTP 502",
    );
  } finally {
    f.cleanup();
  }
});

test("a collected record outside its schema is an error for that run alone and is never written", () => {
  const f = fixture({ count: 2, conclusion: "Penelope waits at the loom", conclusionRun: 13 });
  try {
    const child = f.invoke();
    expect(existsSync(join(f.out, "run-13-attempt-1.json")), "NEVER_WRITTEN").toBe(false);
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain(
      "run 13 attempt 1 — Error: Record refused by its schema: run.run.conclusion is not in its expected form",
    );
    expect(f.json("collection.json").errors).toEqual([
      { run: 13, attempt: 1, error: "Error: Record refused by its schema" },
    ]);
    expect(f.json("run-12-attempt-1.json").run.conclusion).toBe("success");
    expect(f.json("summary.json").collectionCoverage.missingAttempts).toEqual([
      "odysseus/chronicle/13/1",
    ]);
  } finally {
    f.cleanup();
  }
});

test("scheduled artifact seed requests count toward the hard limit", () => {
  const f = fixture({ count: 2, headerlessDownloads: true });
  try {
    f.seed({ "run-12-attempt-1.json": seededSnapshot(12) });
    const child = f.invoke(["--seed", "main", "--request-budget", "6", "--reserve", "500"]);
    expect(f.calls()).toHaveLength(6);
    expect(f.calls()[0]).toBe("rate_limit");
    expect(f.calls()[3]).toContain("actions/artifacts/77/zip");
    expect(child.exitCode).toBe(0);
    expect(f.json("collection.json").requestBudget.requests).toBe(6);
    expect(f.json("summary.json").coverage.incompleteAttempts).toBe(1);
    expect(f.json("run-13-attempt-1.json").problems[0]).toContain("TimingBudgetStop:");
  } finally {
    f.cleanup();
  }
});

test("native discovery failure retains its fixed window and writes coverage instead of throwing past the archive", () => {
  const f = fixture({ discoveryFailure: true });
  try {
    const before = Date.now(),
      child = f.invoke();
    expect(existsSync(join(f.out, "collection.json"))).toBe(true);
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain("changing run inventory");
    const c = f.json("collection.json");
    expect(c.errors.some((e: any) => e.error.includes("changing run inventory"))).toBe(true);
    expect(Date.parse(c.until)).toBeLessThanOrEqual(Date.now() - 15 * 60000);
    expect(Date.parse(c.until)).toBeGreaterThanOrEqual(before - 15 * 60000);
    expect(existsSync(join(f.out, "summary.json"))).toBe(true);
    expect(f.calls().some((p) => p.includes("contract.yml"))).toBe(true);
  } finally {
    f.cleanup();
  }
});

test("the retired --reservations collection is refused by name: the client-side lease retired (#5259)", () => {
  const f = fixture({ count: 1 });
  try {
    const child = f.invoke(["--reservations"]);
    expect(child.exitCode).toBe(1);
    expect(new TextDecoder().decode(child.stderr)).toContain(
      "--reservations retired with the client-side lease (#5259)",
    );
    expect(existsSync(join(f.out, "reservations.json")), "NO_RESERVATION_ARCHIVE").toBe(false);
  } finally {
    f.cleanup();
  }
});

test.each(["publish", "archive", "report", "record", "enrich"])(
  "%s refuses --observations, which only collect can honour",
  (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-timing-options-"));
    try {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "scripts/ci-timings.ts",
          mode,
          "--repo",
          repository,
          "--observations",
          ...(mode === "archive" ? [] : ["--out", join(dir, "out")]),
        ],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, PATH: dir }, timeout: 30000 },
      );
      expect(child.stderr.toString(), "NAMED_REFUSAL").toContain(
        "--observations applies to collect only",
      );
      expect(child.exitCode).toBe(1);
      expect(existsSync(join(dir, "out"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each(["failure", "startup_failure"])(
  "collect records a verified empty %s attempt without failing acquisition",
  (conclusion) => {
    const f = fixture({ conclusion, inventory: { total_count: 0, jobs: [] } });
    try {
      const child = f.invoke();
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(f.json("run-12-attempt-1.json")).toMatchObject({
        noJobs: true,
        jobs: [],
        problems: [],
      });
      expect(f.json("summary.json").coverage).toMatchObject({
        noJobAttempts: 1,
        incompleteAttempts: 0,
      });
    } finally {
      f.cleanup();
    }
  },
);
test.each([
  {
    conclusion: "success",
    inventory: { total_count: 0, jobs: [] },
    reason: "Completed attempt has no available jobs",
  },
  {
    conclusion: "failure",
    inventory: { total_count: 1, jobs: [] },
    reason: "Incomplete job pagination",
  },
  { conclusion: "failure", jobsError: true, reason: "SyntaxError" },
])("collect names the run and explains an unavailable job inventory: %j", (config) => {
  const f = fixture(config);
  try {
    const child = f.invoke();
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain("run 12 attempt 1");
    expect(child.stderr.toString()).toContain(config.reason);
    expect(f.json("summary.json").coverage.noJobAttempts).toBe(0);
  } finally {
    f.cleanup();
  }
});

test("the hourly 100-PR workload collects merge evidence within the same 200 requests before enrichment saturates", async () => {
  const { mergeRecorder } = await import("../ci-merge-events");
  const lines: string[] = [];
  const head = "b".repeat(40),
    base = "a".repeat(40);
  const marker = mergeRecorder({
    env: {
      GITHUB_REPOSITORY: repository,
      PR: "42",
      DRY_RUN: "false",
      GITHUB_SHA: base,
      HEAD_SHA: head,
      GITHUB_RUN_ID: "601",
      GITHUB_RUN_ATTEMPT: "1",
    },
    now: () => Date.parse("2026-07-12T10:01:00Z"),
    out: (line) => lines.push(line),
  });
  marker.admitted();
  marker.candidate({ head, base });
  marker.finish(0);
  const f = fixture({ count: 24, pullCount: 100, mergeLog: lines.join("\n") });
  try {
    f.seed({ "run-12-attempt-1.json": seededSnapshot(12) });
    const result = f.invoke([
      "--seed",
      "main",
      "--observations",
      "--request-budget",
      "200",
      "--reserve",
      "500",
      "--until",
      "2026-07-12T11:00:00Z",
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const calls = f.calls();
    expect(calls).toHaveLength(200);
    expect(f.json("collection.json")).toMatchObject({
      status: "partial",
      requestBudget: { requests: 200, limit: 200, reserve: 500 },
    });
    expect(f.json("enrichment.json").expectedPRs).toHaveLength(100);
    expect(calls.some((p) => p.includes("merge.yml/runs"))).toBe(true);
    expect(calls.findIndex((p) => p.endsWith("actions/jobs/602/logs"))).toBeLessThan(
      calls.findIndex((p) => p.endsWith("pulls/42")),
    );
    expect(f.json("event-merge-601-1-outcome.json").merge).toMatchObject({
      reason: "merged",
      candidateHead: head,
    });
    expect(f.json("summary.json").throughput.mergeDemand[0]).toMatchObject({
      request: "merge-601-1",
      outcome: "merged",
      waitSeconds: 60,
    });
    expect(f.json("collection.json").requestBudget.stopped).toMatch(/before (pulls|issues)\//);
  } finally {
    f.cleanup();
  }
});

test("merge observations retain a dispatch when the shared reserve stops the log", () => {
  const f = fixture({ remaining: 503, mergeLog: "unreachable" });
  try {
    const child = f.invoke(["--observations", "--until", "2026-07-12T11:00:00Z"]);
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(f.calls()).toHaveLength(4);
    expect(f.calls().at(-1)).toContain("actions/runs/601/attempts/1/jobs");
    expect(f.json("collection.json")).toMatchObject({
      status: "partial",
      requestBudget: { requests: 4, remaining: 500 },
      observationProblems: ["merge-601-1 evidence unavailable"],
    });
    expect(f.json("event-merge-601-1-requested-unknown.json").merge).toMatchObject({
      phase: "requested",
      head: null,
    });
  } finally {
    f.cleanup();
  }
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { publishEvents } from "../ci-event-publish";
import { git } from "../../packages/core/tests/git-fixture";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const repository = "odysseus/chronicle",
  ref = "refs/heads/brain-ci-metrics";
const event = (id = "event-1") => ({
  version: 1,
  id,
  repository,
  kind: "work-started",
  at: "2026-07-12T00:00:00Z",
  worker: "worker-1",
  task: "task-1",
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-events-"));
  dirs.push(root);
  const remote = join(root, "remote.git");
  git(root, "init", "--bare", remote);
  const clones = ["one", "two"].map((name) => {
    const clone = join(root, name);
    mkdirSync(clone);
    git(clone, "init");
    git(clone, "remote", "add", "origin", remote);
    const dir = join(clone, "events");
    mkdirSync(dir);
    return { root: clone, dir, repository };
  });
  return { root, remote, one: clones[0]!, two: clones[1]! };
}
function record(dir: string, value: object) {
  writeFileSync(join(dir, `event-${(value as { id: string }).id}.json`), JSON.stringify(value));
}

test("publishing the same batch twice adds nothing and conflicting IDs cannot rewrite history", async () => {
  const { one, remote } = setup();
  record(one.dir, event());
  const first = await publishEvents(one);
  expect(first.added, "FIRST_BATCH_PUBLISHED").toBe(1);
  expect(await publishEvents(one)).toEqual({ added: 0, existing: 1, head: first.head });
  expect(JSON.parse(git(remote, "show", `${ref}:events/event-1.json`))).toEqual(event());
  record(one.dir, { ...event(), task: "task-2" });
  await expect(publishEvents(one)).rejects.toThrow("different content");
  expect(git(remote, "rev-parse", ref)).toBe(first.head!);
});

test("unsafe hostnames, outside paths and names are refused before any push", async () => {
  const { one, remote } = setup();
  for (const extra of [
    { worker: "ithaca.example.invalid" },
    { task: "/outside/crew" },
    { orchestrator: "ithaca.example.invalid" },
    { worker: "al" + "ain" },
    { evidence: "/outside/crew" },
  ]) {
    record(one.dir, { ...event(), ...extra });
    await expect(publishEvents(one), "UNSAFE_EVENT_REFUSED").rejects.toThrow();
    expect(git(remote, "for-each-ref", "--format=%(refname)"), "NOTHING_PUSHED").toBe("");
  }
});

test("two machines pushing concurrently both land their immutable events", async () => {
  const { root, one, two, remote } = setup();
  record(one.dir, event("one"));
  record(two.dir, event("two"));
  const script = join(root, "contender.ts"),
    source = resolve(import.meta.dir, "../ci-event-publish.ts");
  // Both processes inspect the same missing remote before either may push.
  writeFileSync(
    script,
    `import {existsSync,writeFileSync} from "node:fs";
    import {publishEvents, GitEventStore} from ${JSON.stringify(source)};
    const [root,dir,id,barrier]=process.argv.slice(2);
    const store=new GitEventStore(root), read=store.read.bind(store); let first=true;
    store.read=async()=>{ const snapshot=await read(); if(first){first=false;writeFileSync(barrier+id,"ready");
      const deadline=Date.now()+10000;while(!existsSync(barrier+"1")||!existsSync(barrier+"2")){if(Date.now()>deadline)throw Error("barrier timeout");await Bun.sleep(5);}}
      return snapshot; };
    console.log(JSON.stringify(await publishEvents({root,dir,repository:${JSON.stringify(repository)},store})));`,
  );
  const children = [one, two].map((options, i) =>
    Bun.spawn(
      [process.execPath, script, options.root, options.dir, String(i + 1), join(root, "barrier-")],
      { stdout: "pipe", stderr: "pipe" },
    ),
  );
  const results = await Promise.all(
    children.map(async (child) => {
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, err).toBe(0);
      return JSON.parse(out);
    }),
  );
  expect(results.map((r) => r.added)).toEqual([1, 1]);
  expect(git(remote, "ls-tree", "-r", "--name-only", ref).split("\n")).toEqual([
    "events/one.json",
    "events/two.json",
  ]);
  expect(git(remote, "rev-list", "--count", ref)).toBe("2");
});

test("publication preserves unrelated monthly archive content and the caller index", async () => {
  const { one, remote } = setup();
  git(one.root, "config", "user.name", "Odysseus");
  git(one.root, "config", "user.email", "odysseus@example.invalid");
  mkdirSync(join(one.root, "2026-07"));
  writeFileSync(join(one.root, "2026-07", "runs.json"), "[]\n");
  git(one.root, "add", "2026-07/runs.json");
  git(one.root, "commit", "-m", "archive seed");
  git(one.root, "push", "origin", `HEAD:${ref}`);
  const parent = git(one.root, "rev-parse", "HEAD"),
    before = git(one.root, "ls-files", "--stage");
  record(one.dir, event());
  const result = await publishEvents(one);
  expect(git(remote, "show", `${ref}:2026-07/runs.json`)).toBe("[]");
  expect(git(remote, "rev-parse", `${result.head}^`)).toBe(parent);
  expect(git(one.root, "ls-files", "--stage")).toBe(before);
  expect(git(one.root, "rev-parse", "HEAD")).toBe(parent);
});

test("an unsafe batch leaves another input directory usable and bounded batches retain local files", async () => {
  const { one, two, remote } = setup();
  record(one.dir, { ...event(), task: "/outside/crew" });
  await expect(publishEvents(one)).rejects.toThrow();
  record(two.dir, {
    ...event("safe"),
    kind: "preempted",
    orchestrator: "orchestrator-1",
    reason: "other",
  });
  expect((await publishEvents(two)).added).toBe(1);
  for (let i = 0; i < 101; i++) record(two.dir, event(`bounded-${i}`));
  const head = git(remote, "rev-parse", ref);
  await expect(publishEvents(two)).rejects.toThrow("batch exceeds 100");
  expect(git(remote, "rev-parse", ref)).toBe(head);
  expect(await Bun.file(join(two.dir, "event-bounded-100.json")).exists()).toBe(true);
});

test("the CLI records and publishes preemption and admission waits with stable IDs", async () => {
  const { one, remote } = setup(),
    script = resolve(import.meta.dir, "../ci-timings.ts");
  async function cli(...args: string[]) {
    const child = Bun.spawn(
      [process.execPath, script, ...args, "--repo", repository, "--out", one.dir],
      { cwd: one.root, stdout: "pipe", stderr: "pipe" },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, err).toBe(0);
    return out;
  }
  const input = join(one.root, "input.json");
  writeFileSync(
    input,
    JSON.stringify({ ...event("preempted-1"), kind: "preempted", orchestrator: "orchestrator-1" }),
  );
  await cli("record", "--event", input);
  for (const kind of ["wait-started", "wait-finished"]) {
    writeFileSync(
      input,
      JSON.stringify({ ...event(kind), kind, task: "admission-slot-1", reason: "other" }),
    );
    await cli("record", "--event", input);
  }
  expect(JSON.parse(await cli("publish"))).toMatchObject({ added: 3, existing: 0 });
  expect(JSON.parse(await cli("publish"))).toMatchObject({ added: 0, existing: 3 });
  expect(JSON.parse(git(remote, "show", `${ref}:events/preempted-1.json`)).orchestrator).toBe(
    "orchestrator-1",
  );
});

test("unknown versions, duplicate IDs and oversized records fail before remote publication", async () => {
  const { one, remote } = setup();
  record(one.dir, { ...event(), version: 2 });
  await expect(publishEvents(one)).rejects.toThrow("Invalid coordination event");
  record(one.dir, event());
  writeFileSync(join(one.dir, "event-alias.json"), JSON.stringify(event()));
  await expect(publishEvents(one)).rejects.toThrow("Duplicate event ID");
  rmSync(join(one.dir, "event-alias.json"));
  writeFileSync(join(one.dir, "event-event-1.json"), " ".repeat(8193));
  await expect(publishEvents(one)).rejects.toThrow("size bounds");
  expect(git(remote, "for-each-ref", "--format=%(refname)")).toBe("");
});

test("merge requests join only their own observations, preserving refused, dry, interrupted and unobserved work across publication", async () => {
  const { one } = setup();
  const { collectMergeEvents, mergeRecorder, mergeDemand } = await import("../ci-merge-events");
  const { GitArchiveStore, readArchive } = await import("../ci-archive");
  const since = "2026-07-12T00:00:00Z",
    until = "2026-07-13T00:00:00Z";
  const events = new Map<number, string[]>();
  const head = "a".repeat(40),
    base = "b".repeat(40);
  const runs = [1, 2, 3, 4, 5].map((id) => {
    const dry = id === 4;
    const lines: string[] = [];
    const recorder = mergeRecorder({
      env: {
        GITHUB_REPOSITORY: repository,
        PR: "7",
        DRY_RUN: String(dry),
        GITHUB_SHA: base,
        HEAD_SHA: head,
        GITHUB_RUN_ID: String(id),
        GITHUB_RUN_ATTEMPT: "1",
      },
      now: () => Date.parse(since) + 30000,
      out: (line) => lines.push(`${since} ${line}`),
    });
    recorder.admitted();
    if (id !== 2)
      recorder.candidate({
        head: id === 1 ? "c".repeat(40) : head,
        base: id === 1 ? "d".repeat(40) : base,
      });
    if (id === 1) recorder.confirmation("base-advanced");
    if (id === 3) recorder.confirmation("other");
    if (id === 2) recorder.moved();
    if (id !== 3) recorder.finish(id === 2 ? 1 : 0);
    events.set(id, lines);
    return {
      id,
      event: "workflow_dispatch",
      path: ".github/workflows/merge.yml",
      head_branch: "main",
      head_sha: base,
      run_attempt: 1,
      created_at: since,
      status: id === 5 ? "queued" : "completed",
      display_title: (dry ? "Dry-run merge" : "Merge") + " of PR 7",
    };
  });
  const api = {
    async json(path: string) {
      if (path.includes("merge.yml/runs")) return { total_count: runs.length, workflow_runs: runs };
      const id = Number(path.split("/")[2]);
      return { jobs: [{ id, name: "merge", run_id: id, run_attempt: 1 }] };
    },
    async log(id: number) {
      return events.get(id)!.join("\n");
    },
  };
  expect(await collectMergeEvents(api, repository, one.dir, since, until)).toEqual([]);
  const result = await publishEvents(one);
  expect(result.added).toBe(14);
  expect(await collectMergeEvents(api, repository, one.dir, since, until)).toEqual([]);
  expect(await publishEvents(one)).toEqual({ added: 0, existing: 14, head: result.head });
  const { rows } = await readArchive(new GitArchiveStore(one.root), repository);
  const observed = rows.event as import("../ci-throughput").WorkEvent[];
  const demand = mergeDemand(observed, Date.parse(since), Date.parse(until))!;
  expect(demand.map((r) => [r.outcome, r.waitSeconds])).toEqual([
    ["merged", 30],
    ["head-changed", 30],
    ["unknown", 30],
    ["would-merge", null],
    ["unknown", null],
  ]);
  expect(demand[0]).toMatchObject({
    head,
    base,
    candidateHead: "c".repeat(40),
    candidateBase: "d".repeat(40),
    confirmation: "base-advanced",
    request: "merge-1-1",
  });
  expect(demand[1]).toMatchObject({
    candidateHead: null,
    candidateBase: null,
    confirmationAt: null,
  });
  expect(demand[2]).toMatchObject({
    candidateHead: head,
    candidateBase: base,
    confirmation: "other",
    outcome: "unknown",
  });
  expect(demand[3]).toMatchObject({ candidateHead: head, candidateBase: base, confirmation: null });
  const contradictory = observed.map((e) =>
    e.id === "merge-1-1-outcome" ? { ...e, merge: { ...e.merge!, candidateHead: head } } : e,
  );
  expect(mergeDemand(contradictory, 0, Infinity)![0]).toMatchObject({
    candidateHead: null,
    candidateBase: null,
    outcome: "unknown",
    confirmation: null,
  });
  const reversed = observed.map((e) => (e.id === "merge-1-1-outcome" ? { ...e, at: since } : e));
  expect(mergeDemand(reversed, 0, Infinity)![0]!.outcome).toBe("unknown");
  expect(demand[4]!.admittedAt).toBeNull();
  expect(mergeDemand([], 0, Infinity)).toBeNull();
  const first = observed[0]!;
  record(one.dir, { ...first, merge: { ...first.merge, reason: "arbitrary text" } });
  await expect(publishEvents(one)).rejects.toThrow("Invalid merge event");
});

test("merge inventory preserves unobserved reruns and joins later markers without inventing dispatch or wait", async () => {
  const { one } = setup();
  const { collectMergeEvents, mergeRecorder, mergeDemand } = await import("../ci-merge-events");
  const { GitArchiveStore, readArchive } = await import("../ci-archive");
  const start = "2026-07-12T10:00:00Z",
    end = "2026-07-12T11:00:00Z";
  const base = "b".repeat(40),
    head = "a".repeat(40);
  const run = {
    id: 1,
    run_attempt: 2,
    event: "workflow_dispatch",
    path: ".github/workflows/merge.yml",
    head_branch: "main",
    head_sha: base,
    created_at: start,
    status: "completed",
    display_title: "Merge of PR 7",
  };
  let recovered = false;
  const api = {
    async json(path: string) {
      if (path.includes("merge.yml/runs")) return { total_count: 1, workflow_runs: [run] };
      const attempt = path.includes("attempts/1/") ? 1 : 2;
      if (attempt === 2 && !recovered) return { jobs: [] };
      return { jobs: [{ id: attempt, name: "merge", run_id: 1, run_attempt: attempt }] };
    },
    async log(attempt: number) {
      const lines: string[] = [];
      const recorder = mergeRecorder({
        env: {
          GITHUB_REPOSITORY: repository,
          PR: "7",
          DRY_RUN: "false",
          GITHUB_SHA: base,
          HEAD_SHA: head,
          GITHUB_RUN_ID: "1",
          GITHUB_RUN_ATTEMPT: String(attempt),
        },
        now: () => Date.parse(start) + attempt * 60000,
        out: (line) => lines.push(line),
      });
      recorder.admitted();
      recorder.candidate({ head, base });
      recorder.finish(attempt === 1 ? 1 : 0);
      return lines.join("\n");
    },
  };
  const read = async () =>
    mergeDemand(
      (await readArchive(new GitArchiveStore(one.root), repository)).rows
        .event as import("../ci-throughput").WorkEvent[],
      Date.parse(start),
      Date.parse(end),
    );
  for (let i = 0; i < 2; i++) {
    expect(await collectMergeEvents(api, repository, one.dir, start, end)).toEqual([
      "merge-1-2 evidence unavailable",
    ]);
    const result = await publishEvents(one);
    if (i) expect(result.added).toBe(0);
    const rows = await read();
    expect(rows?.map((r) => r.request)).toEqual(["merge-1-1", "merge-1-2"]);
    expect(rows![1]).toMatchObject({
      requestedAt: null,
      admittedAt: null,
      waitSeconds: null,
      confirmation: null,
      outcome: "unknown",
      finishedAt: null,
      head: null,
      candidateHead: null,
      candidateBase: null,
    });
  }
  recovered = true;
  expect(await collectMergeEvents(api, repository, one.dir, start, end)).toEqual([]);
  await publishEvents(one);
  const rows = await read();
  expect(rows).toHaveLength(2);
  expect(rows![1]).toMatchObject({
    requestedAt: null,
    admittedAt: "2026-07-12T10:02:00.000Z",
    waitSeconds: null,
    head,
    candidateHead: head,
    candidateBase: base,
    outcome: "merged",
  });
});

test("a merge that never reached its gate is recorded once from the job inventory, never from a missing marker", async () => {
  const { one } = setup();
  const { collectMergeEvents, mergeDemand } = await import("../ci-merge-events");
  const { GitArchiveStore, readArchive } = await import("../ci-archive");
  const start = "2026-07-12T10:00:00Z",
    end = "2026-07-12T11:00:00Z";
  const gate = "Evaluate every merge gate, then squash-merge the exact head";
  const workflow = await Bun.file(
    resolve(import.meta.dir, "../../.github/workflows/merge.yml"),
  ).text();
  expect(workflow, "GATE_STEP_IS_THE_WORKFLOWS").toContain(`      - name: ${gate}\n`);
  const step = (name: string, conclusion: string | null) => ({ name, conclusion });
  const job = (conclusion: string, steps: object[]) => ({
    total_count: 1,
    jobs: [{ name: "merge", status: "completed", conclusion, steps }],
  });
  // The first three are GitHub's answers for a merge cancelled in the queue, one
  // cancelled in setup and one whose setup failed.
  const cases: { conclusion: string; inventory: any; admitted: false | null; attempts?: number }[] =
    [
      { conclusion: "cancelled", inventory: { total_count: 0, jobs: [] }, admitted: false },
      {
        conclusion: "cancelled",
        inventory: job("cancelled", [step("Set up job", "success"), step(gate, "skipped")]),
        admitted: false,
      },
      {
        conclusion: "failure",
        inventory: job("failure", [step("Run setup", "failure"), step(gate, "skipped")]),
        admitted: false,
      },
      // Nothing below proves that the gate never ran.
      { conclusion: "cancelled", inventory: { jobs: [] }, admitted: null },
      { conclusion: "cancelled", inventory: { total_count: 1, jobs: [] }, admitted: null },
      { conclusion: "success", inventory: { total_count: 0, jobs: [] }, admitted: null },
      { conclusion: "failure", inventory: job("failure", [step(gate, "failure")]), admitted: null },
      {
        conclusion: "failure",
        inventory: job("failure", [step("Set up", "failure")]),
        admitted: null,
      },
      { conclusion: "cancelled", inventory: job("cancelled", [step(gate, null)]), admitted: null },
      { conclusion: "success", inventory: job("success", [step(gate, "skipped")]), admitted: null },
      {
        conclusion: "cancelled",
        inventory: { total_count: 0, jobs: [] },
        admitted: false,
        attempts: 2,
      },
    ];
  const runs = cases.map(({ conclusion, attempts }, i) => ({
    id: i + 1,
    event: "workflow_dispatch",
    path: ".github/workflows/merge.yml",
    head_branch: "main",
    head_sha: "b".repeat(40),
    run_attempt: attempts ?? 1,
    created_at: start,
    status: "completed",
    conclusion,
    display_title: "Merge of PR 7",
  }));
  let reads: string[] = [];
  const api = {
    async json(path: string) {
      if (path.includes("merge.yml/runs")) return { total_count: runs.length, workflow_runs: runs };
      reads.push(path);
      const [id, attempt] = /runs\/(\d+)\/attempts\/(\d+)/.exec(path)!.slice(1).map(Number);
      const { inventory } = cases[id! - 1]!;
      return {
        ...inventory,
        jobs: inventory.jobs.map((j: object) => ({
          id: id! * 10,
          run_id: id,
          run_attempt: attempt,
          ...j,
        })),
      };
    },
    async log() {
      return "setup output without a marker";
    },
  };
  const lost = cases.flatMap(({ admitted }, i) =>
    admitted === null ? [`merge-${i + 1}-1 evidence unavailable`] : [],
  );
  const collect = () => collectMergeEvents(api, repository, one.dir, start, end);
  expect(await collect(), "VERIFIED_ABSENCE_IS_NOT_A_FAILURE").toEqual(lost);
  reads = [];
  expect(await collect()).toEqual(lost);
  expect(reads, "NOT_READ_AGAIN").toHaveLength(lost.length);
  await publishEvents(one);
  const { rows } = await readArchive(new GitArchiveStore(one.root), repository);
  const events = rows.event as import("../ci-throughput").WorkEvent[];
  const demand = mergeDemand(events, Date.parse(start), Date.parse(end))!;
  for (const [i, { admitted, attempts }] of cases.entries())
    for (let attempt = 1; attempt <= (attempts ?? 1); attempt++)
      expect(
        demand.find((r) => r.request === `merge-${i + 1}-${attempt}`),
        `case ${i + 1}`,
      ).toMatchObject({
        outcome: admitted === false ? "never-admitted" : "unknown",
        requestedAt: attempt === 1 ? start : null,
        admittedAt: null,
        waitSeconds: null,
        confirmation: null,
        head: null,
        candidateHead: null,
        finishedAt: null,
      });
  // A marker for the same attempt contradicts the inventory: neither is chosen.
  const { merged } = await outcomes();
  const contradiction = {
    ...merged,
    id: "merge-1-1-outcome",
    merge: { ...merged.merge, request: "merge-1-1" },
  };
  expect(mergeDemand([...events, contradiction], 0, Infinity)![0]).toMatchObject({
    request: "merge-1-1",
    outcome: "unknown",
  });
});

/** One merge outcome, and the same record with every property written in reverse order. */
async function outcomes() {
  const { mergeRecorder } = await import("../ci-merge-events");
  let line = "";
  const recorder = mergeRecorder({
    env: {
      GITHUB_REPOSITORY: repository,
      PR: "7",
      DRY_RUN: "false",
      GITHUB_SHA: "b".repeat(40),
      HEAD_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "9",
      GITHUB_RUN_ATTEMPT: "1",
    },
    now: () => Date.parse("2026-07-12T10:00:00Z"),
    out: (text) => (line = text),
  });
  recorder.finish(0);
  const merged = JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length));
  const reverse = (row: object) => Object.fromEntries(Object.entries(row).reverse());
  const reordered = reverse({ ...merged, merge: reverse(merged.merge) });
  expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(merged));
  expect(reordered).toEqual(merged);
  return {
    merged,
    reordered,
    refused: { ...merged, merge: { ...merged.merge, reason: "refused" } },
  };
}
const compaction = (...rows: object[]) => ({
  records: rows.map((row) => ({ kind: "event" as const, row })),
  refused: [],
  sources: [],
});
async function reportable(root: string) {
  const { GitArchiveStore, readArchive } = await import("../ci-archive");
  const { mergeDemand } = await import("../ci-merge-events");
  const { summarizeThroughput } = await import("../ci-throughput");
  const { rows } = await readArchive(new GitArchiveStore(root), repository);
  const events = rows.event as import("../ci-throughput").WorkEvent[];
  // The scheduled report's own join: a contradictory pair of copies throws here.
  summarizeThroughput(
    [],
    [],
    events,
    { since: "2026-07-12T00:00:00Z", until: "2026-07-13T00:00:00Z", source: "test" },
    { runnerSeconds: null, elapsedSeconds: null, samples: 0 },
    { failedPRFraction: 0, additionalPushes: 0, failedRunCostFraction: 0 },
  );
  return { events, demand: mergeDemand(events, 0, Infinity) };
}

test("a compacted event ID can neither be contradicted by publication nor stored twice", async () => {
  const { one, remote } = setup();
  const { GitArchiveStore, publishBatch } = await import("../ci-archive");
  const { merged, reordered, refused } = await outcomes();
  const store = new GitArchiveStore(one.root);
  expect((await publishBatch(store, repository, compaction(merged))).refused).toEqual([]);
  const head = git(remote, "rev-parse", ref);
  // The archive holds only the monthly copy, as for every hosted merge event.
  expect(git(remote, "ls-tree", "-r", "--name-only", ref)).toBe("2026-07/event.json");
  for (const conflict of [refused, { ...refused, at: "2026-08-01T00:00:00.000Z" }]) {
    record(one.dir, conflict);
    await expect(publishEvents(one), "COMPACTED_CONFLICT_REFUSED").rejects.toThrow(
      "different content",
    );
    expect(git(remote, "rev-parse", ref)).toBe(head);
  }
  for (const same of [merged, reordered]) {
    record(one.dir, same);
    expect(await publishEvents(one), "COMPACTED_COPY_EXISTS").toEqual({
      added: 0,
      existing: 1,
      head,
    });
  }
  const { events, demand } = await reportable(one.root);
  expect(events).toHaveLength(1);
  expect(demand![0]!.outcome).toBe("merged");
});

test("compaction refuses a contradiction of a published event in any month and keeps reports readable", async () => {
  const { one, remote } = setup();
  const { GitArchiveStore, publishBatch } = await import("../ci-archive");
  const { merged, reordered, refused } = await outcomes();
  const store = new GitArchiveStore(one.root);
  record(one.dir, merged);
  await publishEvents(one);
  for (const conflict of [refused, { ...refused, at: "2026-08-01T00:00:00.000Z" }]) {
    const result = await publishBatch(store, repository, compaction(conflict));
    expect(result.refused, "PUBLISHED_COPY_WINS").toEqual([
      { kind: "event", key: merged.id, reason: "conflicting immutable event identity" },
    ]);
    expect((await reportable(one.root)).demand).toMatchObject([{ outcome: "merged" }]);
  }
  const head = git(remote, "rev-parse", ref);
  const again = await publishBatch(store, repository, compaction(reordered, merged));
  expect(again, "REORDERED_COPY_IS_IDENTICAL").toMatchObject({ refused: [], committed: false });
  expect(git(remote, "rev-parse", ref)).toBe(head);
});

test("property order never distinguishes merge events in publication, local reports or archive reads", async () => {
  const { one, remote } = setup();
  const { validateMergeEvent } = await import("../ci-merge-events");
  const { merged, reordered } = await outcomes();
  expect(JSON.stringify(validateMergeEvent(reordered))).toBe(JSON.stringify(merged));
  for (const extra of [
    { ...merged, author: "odysseus" },
    { ...merged, merge: { ...merged.merge, rawLog: "text" } },
  ])
    expect(() => validateMergeEvent(extra)).toThrow("Invalid merge event");
  record(one.dir, reordered);
  const first = await publishEvents(one);
  expect(git(remote, "show", `${ref}:events/${merged.id}.json`)).toBe(JSON.stringify(merged));
  record(one.dir, merged);
  expect(await publishEvents(one)).toEqual({ added: 0, existing: 1, head: first.head });
  // A copy an earlier writer stored in another order still reads as the same event.
  const { GitArchiveStore, MonthFile } = await import("../ci-archive");
  const store = new GitArchiveStore(one.root),
    file = new MonthFile("event");
  file.add(reordered);
  await store.commit(
    await store.read(),
    new Map([["2026-07/event.json", file.serialize()]]),
    "reordered copy",
  );
  expect((await reportable(one.root)).events).toEqual([merged]);
});

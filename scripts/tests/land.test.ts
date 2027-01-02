/** The server-side merge (#5259): every merge gate, writes only with the app token. */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectMergeEvents, mergeDemand, type MergeEvent } from "../ci-merge-events";
import { PROOF_JOBS } from "../ci-proof";
import { collectAttempt } from "../ci-timings";
import { EARLY_BUILD, verifyIntegrationProof } from "../merge/integration-proof";
import { git } from "../../packages/core/tests/git-fixture";
import { emptyRedMain, openRed, type RedMainRecord } from "../red-main/red-main";
import { fixProbeTitle, PROBE_RECEIPT } from "../red-main/red-main-expedite";
import { receiptBlock, type CheckReceipt } from "../checks/check-receipt";
import {
  CLOSE_WAIT,
  fastLaneCoverage,
  landRequest,
  RUN_APPEAR_WAIT_MS,
  runLand,
  UPDATE_WAIT_MS,
  type LandIO,
} from "../merge/land";

const REPO = "odysseus/brain-kit",
  URL = `https://github.com/${REPO}`;
const HEAD = "a".repeat(40),
  BASE = "b".repeat(40),
  OLD_BASE = "1".repeat(40),
  REFRESHED = "2".repeat(40),
  PUSHED = "3".repeat(40),
  SQUASH = "c".repeat(40),
  TREE = "d".repeat(40),
  PROOF_TREE = "e".repeat(40);
const NOW = Date.parse("2026-07-12T00:00:00Z");
const RECEIPT: CheckReceipt = {
  version: 1,
  kind: "brain-check-pr-receipt",
  head: HEAD,
  base: "origin/main",
  mode: "focused",
  startedAt: "2026-07-12T00:00:00Z",
  finishedAt: "2026-07-12T00:01:00Z",
  checks: [
    { name: "all lint and leakage gates", categories: ["changeset"], outcome: "passed" },
    { name: "affected fast invariants", categories: ["verify", "unit"], outcome: "passed" },
  ],
};
const run = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  run_attempt: 1,
  event: "pull_request",
  head_sha: HEAD,
  status: "completed",
  conclusion: "success",
  repository: { html_url: URL },
  head_repository: { html_url: URL },
  pull_requests: [{ number: 7 }],
  ...extra,
});
const job = (name: string, conclusion: string) => ({ name, status: "completed", conclusion });

type Options = {
  env?: Record<string, string>;
  red?: boolean;
  core?: boolean;
  diff?: { root: string; paths: string[]; checkout?: string };
  intermediate?: "only" | "before-confirmation";
  superseded?: { confirmation: "failure" | "cancelled"; cadence: "draft" | "feedback" };
  current?: "passed" | "running" | "failed" | "feedback" | "old-base" | "replaced" | "cancelled";
  liveHead?: string;
  issueMilestone?: string;
  jobs?: ReturnType<typeof job>[];
  proof?: LandIO["verifyIntegrationProof"];
  draftAfterProof?: boolean;
  review?: string | null;
  squashTree?: string;
  /** An open record of test-level failures from main run 11, for the expedited path; `category` makes it category-level. */
  fix?: "test" | "category";
  headProbe?: "success" | "failure";
  /** GitHub never closes the closing issue after the merge, as when the merging app lacks Issues write. */
  staysOpen?: boolean;
  /** The candidate changes the proof system; `qualification` and `lane` are what the lane gates answer. */
  proofSystem?: boolean;
  qualification?: string;
  laneClosed?: boolean;
  /** The merged commit's parents, when not the squash's one parent, the base. */
  parents?: readonly string[];
  /** The PR body's check:pr receipt, when not the default passing one. */
  receipt?: CheckReceipt;
  /** Recorded PR base when it lags main's tip (`BASE`), for stale-base queue refresh (#5620). */
  recordedBase?: string;
  /** `git merge-tree` reports a conflict. */
  conflict?: boolean;
  /** Controls how `update-branch` behaves in stale-base tests. */
  refresh?: "clean" | "tampered-parents" | "tampered-tree" | "never-lands" | "no-ci";
  /** An author's push lands on the PR while the named write runs; `refused` makes that write fail too. */
  push?: { during: "update-branch" | "merge"; refused?: boolean };
  /** main already is in the head, and GitHub's recorded base never catches up. */
  containsMain?: boolean;
};
function fixture(options: Options = {}) {
  const writes: string[][] = [],
    outs: string[] = [],
    errs: string[] = [],
    published: RedMainRecord[] = [];
  let merged = false,
    dispatched = 0,
    readied = false,
    updateRequested = false,
    updatePolls = 0,
    refreshedContractPolls = 0,
    refreshedCiPolls = 0,
    currentPolls = 0,
    metadataPolls = 0;
  let elapsed = NOW;
  const refreshedLanded = () =>
    updateRequested && options.refresh !== "never-lands" && updatePolls >= 2;
  let pushed = false;
  const currentHead = () =>
    pushed ? PUSHED : refreshedLanded() ? REFRESHED : (options.liveHead ?? HEAD);
  const currentBase = () => (refreshedLanded() ? BASE : (options.recordedBase ?? BASE));
  const pull = () => {
    if (updateRequested) updatePolls++;
    return {
      state: "open",
      draft: readied ? options.superseded?.cadence === "draft" : !options.current,
      merged,
      merge_commit_sha: merged ? SQUASH : null,
      body:
        receiptBlock(options.receipt ?? RECEIPT) +
        (options.qualification === undefined ? "" : "\n## Off-main qualification\n"),
      milestone: { title: "0.45.0" },
      head: { sha: currentHead(), repo: { full_name: REPO } },
      base: { ref: "main", sha: currentBase(), repo: { full_name: REPO } },
    };
  };
  const refreshedRun = (id: number, extra: Record<string, unknown> = {}) =>
    run(id, { head_sha: REFRESHED, ...extra });
  const replies: Record<string, () => unknown> = {
    "pulls/7": pull,
    "git/ref/heads/main": () => ({ object: { sha: BASE } }),
    "issues/9": () => ({
      milestone: { title: options.issueMilestone ?? "0.45.0" },
      state: merged && !options.staysOpen ? "closed" : "open",
    }),
    [`actions/workflows/contract.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=10`]:
      () => ({ workflow_runs: [run(18)] }),
    [`actions/workflows/contract.yml/runs?event=pull_request&head_sha=${REFRESHED}&per_page=10`]:
      () => {
        refreshedContractPolls++;
        // Simulate a brief post-update appearance delay before the contract run exists.
        return { workflow_runs: refreshedContractPolls < 2 ? [] : [refreshedRun(28)] };
      },
    [`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${HEAD}&per_page=10`]: () => {
      currentPolls++;
      const pending = options.current === "running" && currentPolls <= 2;
      const replaced = options.current === "replaced" && currentPolls > 1;
      const latest = run(17, {
        ...(pending ? { status: "in_progress", conclusion: null } : {}),
        ...(options.current === "failed" ? { conclusion: "failure" } : {}),
        ...(options.current === "cancelled" ? { conclusion: "cancelled" } : {}),
      });
      if (
        readied &&
        options.intermediate &&
        (options.intermediate === "only" || currentPolls === 2)
      )
        return { workflow_runs: [latest, run(22)] };
      if (readied && options.superseded)
        return {
          workflow_runs: [
            latest,
            run(22, { conclusion: options.superseded.confirmation }),
            run(23),
          ],
        };
      return { workflow_runs: [latest, ...(readied || replaced ? [run(23)] : [])] };
    },
    [`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${REFRESHED}&per_page=10`]: () => {
      if (options.refresh === "no-ci") return { workflow_runs: [] };
      refreshedCiPolls++;
      const syncRun =
        refreshedCiPolls < 2
          ? []
          : [refreshedRun(27, { status: refreshedCiPolls < 3 ? "in_progress" : "completed" })];
      const confirmRun = readied ? [refreshedRun(29)] : [];
      return { workflow_runs: [...syncRun, ...confirmRun] };
    },
    "actions/runs/17/attempts/1/jobs?per_page=100": () => {
      if (options.current === "running" && ++metadataPolls === 1)
        return { total_count: 0, jobs: [] };
      if (options.current)
        return { total_count: 1, jobs: [{ ...job("changeset", "success"), id: 170 }] };
      const jobs = options.jobs ?? [
        job("changeset", "success"),
        job("verify", "success"),
        job("unit (1)", "success"),
        job("pack", "skipped"),
        job("proof", "failure"),
      ];
      return { total_count: jobs.length, jobs };
    },
    "actions/runs/27/attempts/1/jobs?per_page=100": () => {
      const jobs = options.jobs ?? [
        job("changeset", "success"),
        job("verify", "success"),
        job("proof", "failure"),
      ];
      return { total_count: jobs.length, jobs };
    },
    "actions/runs/29/attempts/1/jobs?per_page=100": () => ({
      total_count: 2,
      jobs: [
        { id: 290, name: "changeset", status: "completed", conclusion: "success" },
        { id: 291, name: "verify", status: "completed", conclusion: "success" },
      ],
    }),
    "actions/workflows/red-main-probe.yml/runs?event=workflow_dispatch&per_page=50": () => ({
      workflow_runs: [
        { id: 5 },
        ...(dispatched >= 2
          ? [
              {
                id: 61,
                run_attempt: 1,
                display_title: fixProbeTitle(11, BASE),
                status: "completed",
                conclusion: "failure",
              },
              {
                id: 62,
                run_attempt: 1,
                display_title: fixProbeTitle(11, currentHead()),
                status: "completed",
                conclusion: options.headProbe ?? "success",
              },
            ]
          : []),
      ],
    }),
    "actions/runs/61/attempts/1/jobs?per_page=100": () => ({ jobs: [{ id: 610, name: "probe" }] }),
    "actions/runs/62/attempts/1/jobs?per_page=100": () => ({ jobs: [{ id: 620, name: "probe" }] }),
    "actions/runs/22/attempts/1/jobs?per_page=100": () => ({
      jobs: [{ ...job("changeset", "success"), id: 220 }],
    }),
    "actions/runs/23/attempts/1/jobs?per_page=100": () => ({
      total_count: 2,
      jobs: [
        { id: 230, name: "changeset", status: "completed", conclusion: "success" },
        { id: 231, name: "verify", status: "completed", conclusion: "success" },
      ],
    }),
    [`git/commits/${REFRESHED}`]: () => ({
      parents: (options.refresh === "tampered-parents" ? [HEAD] : [HEAD, BASE]).map((sha) => ({
        sha,
      })),
      tree: {
        sha:
          options.refresh === "tampered-tree" ? "f".repeat(40) : options.core ? PROOF_TREE : TREE,
      },
    }),
    [`git/commits/${PUSHED}`]: () => ({ parents: [{ sha: HEAD }], tree: { sha: TREE } }),
    [`git/commits/${SQUASH}`]: () => ({
      parents: (options.parents ?? [BASE]).map((sha) => ({ sha })),
      tree: { sha: options.squashTree ?? (options.core ? PROOF_TREE : TREE) },
    }),
  };
  let redMain: RedMainRecord = options.fix
    ? openRed(
        emptyRedMain(),
        {
          firstBad: BASE,
          run: 11,
          failures: [
            {
              test: options.fix === "test" ? "tests/raft.test.ts" : null,
              category: "unit",
              verdict: "real",
              reasons: ["in-affected-closure"],
              run: 11,
              sha: BASE,
            },
          ],
        },
        NOW,
      )
    : options.red
      ? openRed(
          emptyRedMain(),
          {
            firstBad: BASE,
            run: 11,
            failures: [
              {
                test: "tests/raft.test.ts",
                category: "unit",
                verdict: "real",
                reasons: ["in-affected-closure"],
                run: 11,
                sha: BASE,
              },
            ],
          },
          NOW,
        )
      : emptyRedMain();
  const receiptBase = options.current === "old-base" ? OLD_BASE : BASE;
  const logs: Record<string, string> = {
    "actions/jobs/610/logs": `${PROBE_RECEIPT} ${JSON.stringify({ purpose: "fix", sha: BASE, tests: ["tests/raft.test.ts"], absent: [], exitCode: 1 })}`,
    "actions/jobs/620/logs": `${PROBE_RECEIPT} ${JSON.stringify({ purpose: "fix", sha: options.recordedBase ? REFRESHED : HEAD, tests: ["tests/raft.test.ts"], absent: [], exitCode: options.headProbe === "failure" ? 1 : 0 })}`,
    "actions/jobs/170/logs":
      options.current === "feedback"
        ? '{"cadence":"feedback"}'
        : `BRAIN_CANDIDATE_RECEIPT ${JSON.stringify({ event: "ready_for_review", head: HEAD, base: receiptBase, checkout: { sha: SQUASH, tree: PROOF_TREE, parents: [receiptBase, HEAD] } })}`,
    "actions/jobs/220/logs": '{"cadence":"draft"}',
    "actions/jobs/230/logs": options.superseded
      ? JSON.stringify({ cadence: options.superseded.cadence })
      : options.fix
        ? '{"cadence":"feedback"}'
        : '{"cadence":"confirmation"}',
    "actions/jobs/290/logs": `{ "cadence": "${options.fix ? "feedback" : "confirmation"}" }`,
  };
  const snapshot = () => ({ oid: null, redMain });
  const io: LandIO = {
    env: {
      PR: "7",
      HEAD_SHA: HEAD,
      ISSUES: `${REPO}#9`,
      DRY_RUN: "true",
      GITHUB_REF: "refs/heads/main",
      ...options.env,
    },
    async gh(...args) {
      if (args[0] === "repo") return REPO;
      if (args[0] === "pr" && args[1] === "view")
        return JSON.stringify({ closingIssuesReferences: [{ url: `${URL}/issues/9` }] });
      if (args.includes("--include"))
        return `HTTP/2 200\r\ndate: ${new Date(NOW).toUTCString()}\r\n\r\n{}`;
      const path = args.at(-1)!.replace(`repos/${REPO}/`, "");
      if (path in logs) return logs[path]!;
      if (!(path in replies)) throw new Error(`Unexpected read ${path}`);
      return JSON.stringify(replies[path]!());
    },
    async ghWrite(...args) {
      writes.push(args);
      const target = args.some((arg) => arg.endsWith("/update-branch")) ? "update-branch" : args[1];
      if (options.push && target === options.push.during) {
        pushed = true;
        if (options.push.refused)
          throw new Error("expected head sha didn't match current head ref");
      }
      if (args[1] === "merge") merged = true;
      if (
        args[0] === "api" &&
        args.includes("PUT") &&
        args.some((arg) => arg.endsWith("/update-branch"))
      )
        updateRequested = true;
      if (args[0] === "api" && args.at(-1)!.startsWith("inputs[tests]=")) dispatched++;
      if (args[0] === "pr" && args[1] === "ready" && !args.includes("--undo")) readied = true;
      return "";
    },
    writeStore: () => ({
      read: snapshot,
      publishRedMain: (_snapshot: unknown, record: RedMainRecord) => {
        published.push(record);
        redMain = record;
        return true;
      },
    }),
    store: () => ({
      root: options.diff?.root ?? "/odysseus",
      read: snapshot,
      git(args: string[]) {
        if (args[0] === "remote") return URL;
        if (args[0] === "rev-parse") return options.diff?.checkout ?? BASE;
        if (args[0] === "diff") {
          const paths =
            options.diff?.paths ??
            (options.core ? ["packages/core/src/raft.ts", "raft.md"] : ["raft.md"]);
          return paths.join(args.includes("-z") ? "\0" : "\n");
        }
        return "";
      },
    }),
    // Each wait advances the clock, so a wait that never completes reaches its bound instead of spinning.
    now: () => elapsed,
    sleep: async (ms) => {
      elapsed += ms;
    },
    out: (line) => outs.push(line),
    err: (line) => errs.push(line),
    hasCommit: () => true,
    mergeTree: () =>
      options.conflict
        ? { exitCode: 1, stdout: "" }
        : { exitCode: 0, stdout: `${options.core ? PROOF_TREE : TREE}\n` },
    isAncestor: (a, b) =>
      (a === BASE && b === HEAD && (options.containsMain ?? false)) ||
      ((options.red ?? false) && a === BASE && b === BASE),
    reviewGate: async () => options.review ?? null,
    classify: () =>
      ({
        base: BASE,
        head: HEAD,
        proofSystem: options.proofSystem ?? false,
        reasons: options.proofSystem ? [{ kind: "path", path: ".github/workflows/ci.yml" }] : [],
      }) as any,
    checkQualification: async () =>
      options.qualification ? ({ refusal: options.qualification } as any) : ({ runs: [] } as any),
    readLane: async () =>
      (options.laneClosed
        ? {
            open: false,
            state: "closed",
            window: [],
            proofSystemSquash: "9".repeat(40),
            decisive: null,
          }
        : { open: true, state: "open", window: [] }) as any,
    verifyIntegrationProof:
      options.proof ??
      (async () => {
        if (options.draftAfterProof) readied = false;
        return {
          run: 21,
          checkout: { tree: PROOF_TREE } as any,
          covered: new Set(["changeset", "verify", "unit"] as const),
        };
      }),
  };
  return { io, writes, outs, errs, published, elapsed: () => elapsed - NOW };
}

test("a dry run evaluates every gate, says what it would merge and writes nothing", async () => {
  const { io, writes, outs } = fixture();
  expect(await runLand(io)).toBe(0);
  expect(writes, "NO_WRITE_IN_A_DRY_RUN").toEqual([]);
  const result = JSON.parse(outs[0]!);
  expect(result).toMatchObject({
    dryRun: true,
    wouldMerge: true,
    pr: 7,
    head: HEAD,
    base: BASE,
    lane: "fast",
    proofRun: 17,
    tree: TREE,
  });
  expect(result.gates).toEqual([
    "exact-head candidate on main's tip",
    "main is not red for this candidate",
    "release milestones",
    "recorded independent review where required",
    "proof-system lane",
    "fast lane",
    "exact-head CI, contract run and check:pr receipt",
  ]);
});

test("a real merge from main marks the draft ready, squashes the exact head with the app token and verifies parent and tree", async () => {
  const { io, writes, outs } = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes).toEqual([
    ["pr", "ready", "7", "--repo", REPO],
    ["pr", "merge", "7", "--repo", REPO, "--squash", "--match-head-commit", HEAD],
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    lane: "fast",
    issues: { closed: [`${REPO}#9`], open: [] },
  });
});

test("a closing issue GitHub never closes after the merge is reported after a bounded wait, never claimed as delivered", async () => {
  const { io, outs, errs, elapsed } = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    staysOpen: true,
  });
  expect(await runLand(io)).toBe(0);
  expect(JSON.parse(outs[0]!).issues, "STILL_OPEN_REPORTED").toEqual({
    closed: [],
    open: [`${REPO}#9`],
  });
  expect(errs.join("\n")).toContain(
    `Merged, but GitHub has not closed ${REPO}#9; no delivery is claimed for them`,
  );
  expect(elapsed(), "BOUNDED_WAIT").toBe(CLOSE_WAIT.attempts * CLOSE_WAIT.ms);
});

test("a squash whose tree differs from the proved one is never claimed", async () => {
  const { io, errs } = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    squashTree: "f".repeat(40),
  });
  expect(await runLand(io)).toBe(1);
  expect(errs.join("\n")).toContain("Actual squash parent/tree differ");
});

for (const [label, options, refusal] of [
  [
    "REAL_MERGE_FROM_A_BRANCH",
    {
      env: {
        DRY_RUN: "false",
        BRAIN_MERGE_TOKEN: "ghs_odysseus",
        GITHUB_REF: "refs/heads/odyssey",
      },
    },
    "A real merge runs only from main's workflow",
  ],
  [
    "REAL_MERGE_WITHOUT_THE_APP_TOKEN",
    { env: { DRY_RUN: "false" } },
    "needs the merge app's token",
  ],
  [
    "HEAD_MOVED",
    { liveHead: "9".repeat(40) },
    `its head is ${"9".repeat(40)}, not the requested ${HEAD}`,
  ],
  ["RED_MAIN", { red: true }, "only a declared fix may confirm or merge"],
  ["MILESTONE_MISMATCH", { issueMilestone: "0.46.0" }, `Release milestone mismatch: ${REPO}#9`],
  [
    "MISSING_REVIEW",
    { review: "No recorded independent review" },
    "No recorded independent review",
  ],
  [
    "FAILED_FAST_LANE_JOB",
    { jobs: [job("changeset", "success"), job("unit (2)", "failure"), job("proof", "failure")] },
    "has failed, cancelled or unfinished jobs: unit (2) (failure)",
  ],
  [
    "CANCELLED_FAST_LANE_JOB",
    { jobs: [job("changeset", "success"), job("verify", "cancelled")] },
    "verify (cancelled)",
  ],
  [
    "CORE_PACKAGE_WITHOUT_CONFIRMATION",
    {
      core: true,
      proof: async () => {
        throw new Error("Missing complete candidate aggregate");
      },
    },
    "Missing complete candidate aggregate",
  ],
] as const)
  test(`refuses before any write: ${label}`, async () => {
    const { io, writes, errs, outs } = fixture(options as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_WRITE`).toEqual([]);
    expect(outs).toEqual([]);
  });

test("a core-package candidate merges on its exact-head confirmation proof, never on the fast lane's evidence", async () => {
  const { io, outs } = fixture({ core: true });
  expect(await runLand(io)).toBe(0);
  expect(JSON.parse(outs[0]!)).toMatchObject({ lane: "full", proofRun: 21, tree: PROOF_TREE });
  // A dry run that would request confirmation evaluates every other gate and requests nothing.
  const confirming = fixture({
    core: true,
    env: { CONFIRM: "true" },
    proof: async () => {
      throw new Error("UNEXPECTED_PROOF_READ");
    },
  });
  expect(await runLand(confirming.io)).toBe(0);
  expect(JSON.parse(confirming.outs[0]!).gates).toContain(
    "would request ready confirmation and wait for it",
  );
  expect(confirming.writes).toEqual([]);
});

// The complete diff of #5016 (248db5e5), before the maintenance worker moved to host-runtime.
const maintenance = [
  ".changeset/4301-maintenance-start-gate.md",
  "packages/ui-sdk/src/server/maintenance-worker.ts",
  "packages/ui-sdk/src/server/worker-launcher.ts",
  "packages/ui-sdk/src/server/worker-status.ts",
  "packages/ui-sdk/tests/maintenance-start-gate.test.ts",
  "packages/ui-sdk/tests/maintenance-worker-kill-child.ts",
];

test("the lane CLI and server require confirmation for #5016 and cross-package test inputs (#5037)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-lane-"));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  try {
    for (const dir of ["ui-sdk", "ui-server", "module-speaking"]) {
      write(
        `packages/${dir}/package.json`,
        JSON.stringify({
          name: dir,
          dependencies: dir === "ui-server" ? { "ui-sdk": "*" } : {},
        }),
      );
    }
    write(maintenance[1]!, "export const deadline = 1;");
    write(
      "packages/ui-sdk/tests/helpers/deadline.ts",
      'import { readFileSync } from "node:fs"; readFileSync(new URL("../../src/server/maintenance-worker.ts", import.meta.url));',
    );
    const helper = "packages/module-speaking/tests/helpers/voyage.ts";
    const source = "packages/module-speaking/src/ship.ts";
    write(source, "export const ship = 1;");
    write(
      helper,
      'import { readFileSync } from "node:fs"; readFileSync(new URL("../../src/ship.ts", import.meta.url));',
    );
    write(
      "packages/ui-server/tests/brain-client.test.ts",
      `
      import "../../ui-sdk/tests/helpers/deadline";
      import "../../module-speaking/tests/helpers/voyage";
      import(unknownInput);
    `,
    );
    const isolated = "packages/module-speaking/src/index.ts";
    write(isolated, "export const song = 1;");
    write("packages/module-speaking/tests/ship.test.ts", 'import "../src/index";');
    const roots = [
      "scripts/ci-plan.ts",
      "tests/raft.test.ts",
      "experiments/raft.ts",
      "website/index.ts",
    ];
    for (const [paths, lane] of [
      [maintenance, "full"],
      [[maintenance[1]!], "full"],
      [[helper], "full"],
      [[source], "full"],
      [[isolated], "fast"],
      [[...roots, isolated], "fast"],
      [roots, "fast"],
      [[...roots, helper], "full"],
      [["packages/unknown/src/index.ts"], "full"],
    ] as const) {
      const label = paths.join(", ");
      const result = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../merge/fast-lane.ts")],
        {
          cwd: root,
          stdin: Buffer.from(paths.join("\n")),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString()), label).toEqual({
        lane,
        paths: paths.length,
        corePaths: [],
      });
      const { io, outs, errs } = fixture({ diff: { root, paths: [...paths] } });
      expect(await runLand(io), errs.join("\n")).toBe(0);
      expect(JSON.parse(outs[0]!), label).toMatchObject({
        lane,
        proofRun: lane === "full" ? 21 : 17,
      });
    }
    const stale = fixture({
      diff: { root, paths: [isolated], checkout: OLD_BASE },
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
      proof: async () => {
        throw new Error("NEEDS_CURRENT_GRAPH_OR_CONFIRMATION");
      },
    });
    expect(await runLand(stale.io)).toBe(1);
    expect(stale.errs.join(" ")).toContain("NEEDS_CURRENT_GRAPH_OR_CONFIRMATION");
    expect(stale.writes).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const confirmEnv = { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus", CONFIRM: "true" };
for (const confirmation of ["failure", "cancelled"] as const)
  for (const cadence of ["draft", "feedback"] as const)
    test(`newer ${cadence} cannot hide requested confirmation ${confirmation} (#3648)`, async () => {
      const { io, writes, errs, elapsed, outs } = fixture({
        core: true,
        env: { ...confirmEnv, ...hosted },
        superseded: { confirmation, cadence },
      });
      expect(await runLand(io)).toBe(1);
      expect(errs.join(" ")).toContain(cadence === "draft" ? "returned to draft" : "superseded");
      expect(elapsed()).toBe(0);
      expect(writes.map((args) => args[1])).toEqual(["ready"]);
      expect(mergeDemand(await collected(outs), 0, Infinity)![0]).toMatchObject({
        candidateHead: HEAD,
        candidateBase: BASE,
        confirmationAt: expect.any(String),
        outcome: "refused",
      });
    });

test("a readiness toggle can precede fresh confirmation but cannot hold the queue indefinitely (#3648)", async () => {
  const request = { core: true, current: "feedback", env: confirmEnv } as const;
  const healthy = fixture({ ...request, intermediate: "before-confirmation" });
  expect(await runLand(healthy.io)).toBe(0);
  expect(healthy.elapsed()).toBe(20_000);
  const missing = fixture({ ...request, intermediate: "only" });
  expect(await runLand(missing.io)).toBe(1);
  expect(missing.errs.join(" ")).toContain("superseded");
  expect(missing.elapsed()).toBe(RUN_APPEAR_WAIT_MS);
  expect(missing.writes.some((args) => args[1] === "merge")).toBe(false);
});

for (const current of ["passed", "running"] as const)
  test(`confirm keeps a ${current} exact confirmation and verifies the whole proof (#6195)`, async () => {
    const { io, writes, elapsed } = fixture({ core: true, current, env: confirmEnv });
    let verified = 0;
    const verify = io.verifyIntegrationProof;
    io.verifyIntegrationProof = async (...args) => {
      verified++;
      return verify(...args);
    };
    expect(await runLand(io)).toBe(0);
    expect(
      writes.map((args) => args[1]),
      "DO_NOT_CANCEL_CURRENT_CONFIRMATION",
    ).toEqual(["merge"]);
    expect(verified).toBe(1);
    expect(elapsed()).toBe(current === "running" ? 40_000 : 0);
  });

for (const current of ["feedback", "old-base"] as const)
  test(`confirm requests fresh proof for ${current} evidence (#6195)`, async () => {
    const { io, writes } = fixture({ core: true, current, env: confirmEnv });
    expect(await runLand(io)).toBe(0);
    expect(writes.map((args) => args[1])).toEqual(["ready", "ready", "merge"]);
    expect(writes[0]).toContain("--undo");
  });

for (const current of ["failed", "cancelled", "replaced"] as const)
  test(`confirm refuses a ${current} confirmation without restarting it (#6195)`, async () => {
    const { io, writes, errs } = fixture({ core: true, current, env: confirmEnv });
    expect(await runLand(io)).toBe(1);
    expect(errs.join(" ")).toContain(current === "replaced" ? "superseded" : "no retry");
    expect(writes).toEqual([]);
  });

test("a current receipt cannot replace final checkout verification (#6195)", async () => {
  const { io, writes, errs } = fixture({
    core: true,
    current: "passed",
    env: confirmEnv,
    proof: async () => {
      throw new Error("Selected job ran a different checkout");
    },
  });
  expect(await runLand(io)).toBe(1);
  expect(errs.join(" ")).toContain("different checkout");
  expect(writes).toEqual([]);
});

test("the request names a PR, its exact head and every issue, and flags only true or false", () => {
  const env = { PR: "7", HEAD_SHA: HEAD, ISSUES: `${REPO}#9, ${REPO}#10` };
  expect(landRequest(env)).toEqual({
    pr: 7,
    head: HEAD,
    issues: [`${REPO}#9`, `${REPO}#10`],
    dryRun: false,
    confirm: false,
    method: "squash",
    fixesRun: undefined,
    dispatcher: undefined,
  });
  expect(landRequest({ ...env, MERGE_METHOD: "merge" }).method).toBe("merge");
  expect(() => landRequest({ ...env, MERGE_METHOD: "rebase" })).toThrow(
    "MERGE_METHOD must be squash or merge",
  );
  expect(() => landRequest({ ...env, MERGE_METHOD: "merge", FIXES_MAIN_RUN: "11" })).toThrow(
    "An expedited fix is recorded as a squash",
  );
  expect(landRequest({ ...env, FIXES_MAIN_RUN: "11", DISPATCHER_ID: "101" })).toMatchObject({
    fixesRun: 11,
    dispatcher: 101,
  });
  expect(() => landRequest({ ...env, FIXES_MAIN_RUN: "main" })).toThrow("FIXES_MAIN_RUN must be");
  expect(() => landRequest({ ...env, FIXES_MAIN_RUN: "11", CONFIRM: "true" })).toThrow(
    "exclude each other",
  );
  expect(() => landRequest({ ...env, PR: "7; true" })).toThrow("positive pull request number");
  expect(() => landRequest({ ...env, HEAD_SHA: "main" })).toThrow("exact 40-character head SHA");
  expect(() => landRequest({ ...env, ISSUES: "" })).toThrow("ISSUES must list");
  expect(() => landRequest({ ...env, ISSUES: "ithaca" })).toThrow("ISSUES must list");
  expect(() => landRequest({ ...env, DRY_RUN: "yes" })).toThrow("DRY_RUN must be true or false");
});

test("fast-lane coverage counts only the categories whose jobs passed", () => {
  expect(
    [
      ...fastLaneCoverage([
        job("unit (1)", "success"),
        job("browser (2)", "failure"),
        job("pack", "skipped"),
        job("determinism (1)", "success"),
      ]),
    ].sort(),
  ).toEqual(["changeset", "unit"]);
});

const EXPEDITED = {
  DRY_RUN: "false",
  BRAIN_MERGE_TOKEN: "ghs_odysseus",
  FIXES_MAIN_RUN: "11",
  DISPATCHER_ID: "101",
};

test("an expedited fix declares itself, dispatches both fix probes with the app token, waits for them and its fast invariants, then squashes and records it", async () => {
  const { io, writes, outs, published } = fixture({ fix: "test", red: true, env: EXPEDITED });
  expect(await runLand(io)).toBe(0);
  expect(
    writes
      .filter((args) => args[0] === "api")
      .map((args) => args.find((arg) => arg.startsWith("inputs[sha]="))),
    "PROBES_AT_BASE_AND_HEAD",
  ).toEqual([`inputs[sha]=${BASE}`, `inputs[sha]=${HEAD}`]);
  expect(
    writes
      .filter((args) => args[0] === "api")
      .every(
        (args) =>
          args.includes("inputs[purpose]=fix") &&
          args.includes("inputs[source_run]=11") &&
          args.includes(`inputs[tests]=${JSON.stringify(["tests/raft.test.ts"])}`),
      ),
  ).toBe(true);
  expect(writes.at(-1), "EXACT_HEAD_SQUASH").toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--squash",
    "--match-head-commit",
    HEAD,
  ]);
  expect(
    published.map((record) => record.last?.action),
    "DECLARED_THEN_RECORDED",
  ).toEqual(["declare-fix", "expedite"]);
  expect(published.at(-1)!.open!.expedited).toEqual([
    {
      pr: 7,
      head: HEAD,
      base: BASE,
      squash: SQUASH,
      baseProbe: 61,
      headProbe: 62,
      feedbackRun: 23,
      actor: 101,
      at: NOW,
    },
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    lane: "expedited",
    expedited: { fixesMainRun: 11, baseProbe: 61, headProbe: 62, feedbackRun: 23 },
  });
});

test("an expedited dry run evaluates the gates as a declared fix would pass them, and writes nothing", async () => {
  const { io, writes, outs, published } = fixture({
    fix: "test",
    red: true,
    env: { FIXES_MAIN_RUN: "11" },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes).toEqual([]);
  expect(published).toEqual([]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    dryRun: true,
    wouldMerge: true,
    expedited: { fixesMainRun: 11, tests: ["tests/raft.test.ts"] },
  });
});

for (const [label, options, refusal] of [
  [
    "MAIN_NOT_RED",
    { env: { FIXES_MAIN_RUN: "11" } },
    "Main is not red: --fixes-main-run needs an open red-main record",
  ],
  [
    "ANOTHER_RUN",
    { fix: "test", red: true, env: { FIXES_MAIN_RUN: "12" } },
    "--fixes-main-run 12 does not match the open red-main record's run 11",
  ],
  [
    "CATEGORY_LEVEL_FAILURES",
    { fix: "category", red: true, env: { FIXES_MAIN_RUN: "11" } },
    "Category-level red failures (unit)",
  ],
  [
    "NO_DISPATCHER",
    { fix: "test", red: true, env: { ...EXPEDITED, DISPATCHER_ID: "" } },
    "DISPATCHER_ID",
  ],
] as const)
  test(`an expedited fix refuses before any write: ${label}`, async () => {
    const { io, writes, errs, published } = fixture(options as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_WRITE`).toEqual([]);
    expect(published).toEqual([]);
  });

test("a fix head whose probe is still red is refused after its evidence and never merged", async () => {
  const { io, writes, errs } = fixture({
    fix: "test",
    red: true,
    headProbe: "failure",
    env: EXPEDITED,
  });
  expect(await runLand(io)).toBe(1);
  expect(errs.join("\n")).toContain(
    "Expedited fix proof refused: the failing tests were not shown green on the fix head",
  );
  expect(
    writes.some((args) => args[1] === "merge"),
    "NO_MERGE",
  ).toBe(false);
});

test("expedited evidence that never completes is refused at its bound, never merged", async () => {
  const { io, writes, errs } = fixture({ fix: "test", red: true, env: EXPEDITED });
  const write = io.ghWrite;
  // The probes are dispatched but never appear.
  io.ghWrite = async (...args) => (args[0] === "api" ? "" : write(...args));
  expect(await runLand(io)).toBe(1);
  expect(errs.join("\n")).toContain("Expedited fix evidence did not complete within 75 minutes");
  expect(writes.some((args) => args[1] === "merge")).toBe(false);
});

// The shared gates (`scripts/merge/merge-gates.ts`) through the merge workflow: the cases integrate.ts's own suites proved
// until the lease retired (#3269, #3271, #2940).
for (const [label, options, refusal] of [
  [
    "PROOF_SYSTEM_WITHOUT_QUALIFICATION",
    { proofSystem: true, qualification: "No Off-main qualification run" },
    "Proof-system candidate refused (.github/workflows/ci.yml): No Off-main qualification run",
  ],
  [
    "PROOF_SYSTEM_LANE_CLOSED",
    { proofSystem: true, laneClosed: true },
    "Proof-system lane closed:",
  ],
  [
    "UNCOVERED_LOCAL_SKIP",
    {
      receipt: {
        ...RECEIPT,
        checks: [
          ...RECEIPT.checks,
          { name: "packed consumer checks", categories: ["pack"], outcome: "skipped" },
        ],
      },
    },
    "Local checks recorded as not run are not covered by exact-head hosted proof: packed consumer checks (skipped; needs pack)",
  ],
] as const)
  test(`refuses before any write: ${label}`, async () => {
    const { io, writes, errs } = fixture(options as unknown as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_WRITE`).toEqual([]);
  });

test("a proof-system candidate with qualification and an open lane passes the lane gate; a local skip its hosted proof covered is accepted", async () => {
  const qualified = fixture({ proofSystem: true });
  expect(await runLand(qualified.io)).toBe(0);
  expect(JSON.parse(qualified.outs[0]!).gates).toContain("proof-system lane");
  const covered = fixture({
    receipt: {
      ...RECEIPT,
      checks: [
        ...RECEIPT.checks,
        { name: "strict typecheck", categories: ["verify"], outcome: "skipped" },
      ],
    },
  });
  expect(await runLand(covered.io), "COVERED_SKIP_ACCEPTED").toBe(0);
});

test("a declared red-main fix skips the proof-system lane through the ordinary path, as the ruling exempts it", async () => {
  const red = openRed(
    emptyRedMain(),
    {
      firstBad: BASE,
      run: 11,
      failures: [
        {
          test: "tests/raft.test.ts",
          category: "unit",
          verdict: "real",
          reasons: ["in-affected-closure"],
          run: 11,
          sha: BASE,
        },
      ],
    },
    NOW,
  );
  const { io, outs } = fixture({
    red: true,
    proofSystem: true,
    laneClosed: true,
    qualification: "No Off-main qualification run",
  });
  io.store = () =>
    ({
      root: "/odysseus",
      read: () => ({ oid: null, redMain: { ...red, open: { ...red.open!, fixes: [7] } } }),
      git: (args: string[]) => (args[0] === "remote" ? URL : "raft.md"),
    }) as any;
  expect(await runLand(io)).toBe(0);
  expect(JSON.parse(outs[0]!).gates).toContain("proof-system lane");
});

test("merge_method=merge lands a merge commit with the exact base first and the exact head second, and the proved tree", async () => {
  const MERGE = { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus", MERGE_METHOD: "merge" };
  const ok = fixture({ env: MERGE, parents: [BASE, HEAD] });
  expect(await runLand(ok.io)).toBe(0);
  expect(ok.writes.at(-1), "MERGE_COMMIT_OF_THE_EXACT_HEAD").toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--merge",
    "--match-head-commit",
    HEAD,
  ]);
  expect(JSON.parse(ok.outs[0]!)).toMatchObject({ merged: true, method: "merge", sha: SQUASH });
  for (const [label, options] of [
    ["PARENTS_SWAPPED", { parents: [HEAD, BASE] }],
    ["ONE_PARENT", { parents: [BASE] }],
    ["OTHER_TREE", { parents: [BASE, HEAD], squashTree: "f".repeat(40) }],
  ] as const) {
    const refused = fixture({ env: MERGE, ...options });
    expect(await runLand(refused.io), label).toBe(1);
    expect(refused.errs.join("\n"), label).toContain("Actual merge commit parent/tree differ");
  }
  // A squash still has the base as its only parent.
  const squash = fixture({
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    parents: [BASE, HEAD],
  });
  expect(await runLand(squash.io), "SQUASH_WITH_TWO_PARENTS_REFUSED").toBe(1);
  expect(squash.errs.join("\n")).toContain("Actual squash parent/tree differ");
});

// Server-side clean-merge refresh when `main` advances while a PR waits in the FIFO queue (#5620).
test("a stale-base dry run reports clean auto-update eligibility without writing, and refuses a conflict", async () => {
  const fast = fixture({ recordedBase: OLD_BASE });
  expect(await runLand(fast.io)).toBe(0);
  expect(fast.writes).toEqual([]);
  expect(JSON.parse(fast.outs[0]!)).toMatchObject({
    dryRun: true,
    wouldMerge: true,
    wouldUpdateBranch: true,
    staleBase: OLD_BASE,
    head: HEAD,
    base: BASE,
    lane: "fast",
    tree: TREE,
  });

  const core = fixture({ recordedBase: OLD_BASE, core: true });
  expect(await runLand(core.io)).toBe(0);
  expect(core.writes).toEqual([]);
  expect(JSON.parse(core.outs[0]!).gates).toContain(
    "would request ready confirmation and wait for it after branch refresh",
  );

  const conflicted = fixture({ recordedBase: OLD_BASE, conflict: true });
  expect(await runLand(conflicted.io), "CONFLICT_DRY_RUN_REFUSED").toBe(1);
  expect(conflicted.errs.join("\n")).toContain("does not merge cleanly onto main's tip");
  expect(conflicted.writes).toEqual([]);
});

test("a stale-base fast-lane merge refreshes cleanly via update-branch, waits for refreshed CI and contract, and squashes the refreshed head", async () => {
  const { io, writes, outs } = fixture({
    recordedBase: OLD_BASE,
    refresh: "clean",
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes[0], "ATOMIC_UPDATE_BRANCH").toEqual([
    "api",
    "--method",
    "PUT",
    `repos/${REPO}/pulls/7/update-branch`,
    "-f",
    `expected_head_sha=${HEAD}`,
  ]);
  expect(writes.at(-1), "SQUASH_REFRESHED_HEAD").toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--squash",
    "--match-head-commit",
    REFRESHED,
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    head: REFRESHED,
    updatedFrom: HEAD,
    base: BASE,
    lane: "fast",
    proofRun: 27,
  });
});

test("a stale-base core-package merge refreshes cleanly, requests confirmation automatically and squashes the verified head", async () => {
  const verified: string[] = [];
  const { io, writes, outs } = fixture({
    recordedBase: OLD_BASE,
    core: true,
    refresh: "clean",
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" }, // CONFIRM defaults to false; refreshed core PR still requests confirmation.
    proof: async (_root, _repo, candidate) => {
      verified.push(candidate.head);
      return {
        run: 29,
        checkout: { tree: PROOF_TREE } as any,
        covered: new Set(["changeset", "verify", "unit"] as const),
      };
    },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes[0]).toEqual([
    "api",
    "--method",
    "PUT",
    `repos/${REPO}/pulls/7/update-branch`,
    "-f",
    `expected_head_sha=${HEAD}`,
  ]);
  expect(
    writes.some((args) => args[0] === "pr" && args[1] === "ready"),
    "CONFIRMATION_REQUESTED",
  ).toBe(true);
  expect(verified, "VERIFIED_REFRESHED_HEAD").toEqual([REFRESHED]);
  expect(writes.at(-1)).toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--squash",
    "--match-head-commit",
    REFRESHED,
  ]);
  expect(JSON.parse(outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    head: REFRESHED,
    updatedFrom: HEAD,
    base: BASE,
    lane: "full",
    proofRun: 29,
  });
});

for (const [label, options, refusal] of [
  [
    "STALE_CONFLICT",
    {
      recordedBase: OLD_BASE,
      conflict: true,
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    },
    "does not merge cleanly onto main's tip",
  ],
  [
    "STALE_RED_MAIN",
    {
      recordedBase: OLD_BASE,
      red: true,
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    },
    "only a declared fix may confirm or merge",
  ],
  [
    "STALE_MILESTONE_MISMATCH",
    {
      recordedBase: OLD_BASE,
      issueMilestone: "0.46.0",
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    },
    `Release milestone mismatch: ${REPO}#9`,
  ],
  [
    "STALE_MISSING_REVIEW",
    {
      recordedBase: OLD_BASE,
      review: "No recorded independent review",
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    },
    "No recorded independent review",
  ],
  [
    "STALE_CLOSED_PROOF_LANE",
    {
      recordedBase: OLD_BASE,
      proofSystem: true,
      laneClosed: true,
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    },
    "Proof-system lane closed:",
  ],
] as const)
  test(`a stale-base real merge refuses before calling update-branch: ${label}`, async () => {
    const { io, writes, errs } = fixture(options as Options);
    expect(await runLand(io), label).toBe(1);
    expect(errs.join("\n"), label).toContain(refusal);
    expect(writes, `${label}_NO_UPDATE_BRANCH`).toEqual([]);
  });

test("a refresh commit whose parents or tree differ from the clean automatic merge is refused before any confirmation or merge", async () => {
  for (const kind of ["tampered-parents", "tampered-tree"] as const) {
    const { io, writes, errs } = fixture({
      recordedBase: OLD_BASE,
      refresh: kind,
      env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
    });
    expect(await runLand(io), kind).toBe(1);
    expect(errs.join("\n"), kind).toContain("refresh produced unexpected commit");
    expect(
      writes.some((args) => args[1] === "merge"),
      `${kind}_NO_MERGE`,
    ).toBe(false);
  }
});

/** The real verifier over a complete selected run 17, with a real checkout commit. `live` answers its own final reads. */
function realProof(root: string, live: (path: string, reply: any) => any) {
  git(root, "init", "-q");
  const object = (type: string, text: string) => {
    writeFileSync(join(root, "object"), text);
    return git(root, "hash-object", "-t", type, "-w", "object").trim();
  };
  const stamp = "Odysseus <odysseus@example.invalid> 1783814400 +0000",
    signed = `author ${stamp}\ncommitter ${stamp}\n\nIthaca\n`;
  // Git reads a merge's parents and tree, so real objects stand in for the fixture's identities.
  const empty = object("tree", ""),
    commit = object("commit", `tree ${empty}\n${signed}`);
  for (const [id, real] of [
    [BASE, commit],
    [HEAD, commit],
    [PROOF_TREE, empty],
  ] as const)
    git(root, "update-ref", `refs/replace/${id}`, real);
  const sha = object("commit", `tree ${PROOF_TREE}\nparent ${BASE}\nparent ${HEAD}\n${signed}`),
    checkout = { sha, tree: PROOF_TREE, parents: [BASE, HEAD] };
  const fresh = (name: string) => name === "verify" || name === "unit";
  const results = Object.fromEntries(
    PROOF_JOBS.map((name) => [name, fresh(name) ? "success" : "skipped"]),
  );
  const jobs = [
    job("changeset", "success"),
    job("proof", "success"),
    job("build", "skipped"),
    job(EARLY_BUILD.name, "skipped"),
    ...PROOF_JOBS.map((name) => job(name === "unit" ? "unit (1)" : name, results[name]!)),
  ].map((entry, i) => ({ ...entry, id: 1000 + i, run_id: 17, head_sha: HEAD }));
  const actual = `[command]/usr/bin/git log -1 --format=%H\n2026-07-12T00:00:00Z ${sha}\n`;
  const selected = {
    selections: Object.fromEntries(PROOF_JOBS.map((name) => [name, String(fresh(name))])),
    results,
    retained: [],
    unitShards: "[1]",
  };
  const proofLog =
    actual +
    `BRAIN_CANDIDATE_RECEIPT ${JSON.stringify({ event: "ready_for_review", head: HEAD, base: BASE, checkout })}\n` +
    `BRAIN_SELECTED_PROOF_RECEIPT ${JSON.stringify(selected)}\nAll selected hosted proof passed; remaining skips are planner-intended.\n`;
  const proof: LandIO["verifyIntegrationProof"] = (_root, repository, candidate, api) =>
    verifyIntegrationProof(
      root,
      repository,
      candidate,
      {
        async json(path) {
          if (path.startsWith("actions/runs/17/")) return { total_count: jobs.length, jobs };
          if (path === `git/commits/${sha}`)
            return { sha, tree: { sha: PROOF_TREE }, parents: [{ sha: BASE }, { sha: HEAD }] };
          return live(path, await api.json(path));
        },
        log: async (id) => (id === jobs[1]!.id ? proofLog : actual),
      },
      () => {},
    );
  return proof;
}

test("a push while the final proof is verified is head-changed, and every other stale candidate is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-proof-"));
  try {
    const outcome = async (live: (path: string, reply: any) => any) => {
      const f = fixture({
        core: true,
        current: "passed",
        env: { ...confirmEnv, ...hosted },
        proof: realProof(root, live),
      });
      const code = await runLand(f.io);
      const line = f.outs.find((s) => s.includes('"phase":"outcome"'))!;
      return {
        code,
        reason: JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length)).merge.reason,
        merges: f.writes.filter((args) => args[1] === "merge").length,
        error: f.errs.join("\n"),
      };
    };
    const pull = (change: object) => (path: string, reply: any) =>
      path === "pulls/7" ? { ...reply, ...change } : reply;
    expect(await outcome((_path, reply) => reply), "REAL_PROOF_MERGES").toMatchObject({
      code: 0,
      reason: "merged",
      merges: 1,
    });
    const stale = { code: 1, merges: 0, error: expect.stringContaining("Candidate became stale") };
    const head = { sha: PUSHED, repo: { full_name: REPO } };
    for (const change of [{ head }, { head, draft: true }, { head, state: "closed" }])
      expect(await outcome(pull(change)), "PUSH_DURING_FINAL_PROOF").toMatchObject({
        ...stale,
        reason: "head-changed",
      });
    for (const change of [
      { draft: true },
      { state: "closed" },
      { base: { ref: "ithaca", sha: BASE, repo: { full_name: REPO } } },
      { head: {} },
      { head: null },
    ])
      expect(await outcome(pull(change)), JSON.stringify(change)).toMatchObject({
        ...stale,
        reason: "refused",
      });
    expect(
      await outcome((path, reply) =>
        path === "git/ref/heads/main" ? { object: { sha: OLD_BASE } } : reply,
      ),
      "MAIN_MOVED",
    ).toMatchObject({ ...stale, reason: "refused" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a push is head-changed when main also moved before the next live read", async () => {
  const outcome = async (head: string, draft = false) => {
    const f = fixture({ core: true, current: "running", env: { ...confirmEnv, ...hosted } });
    const { gh, sleep } = f.io;
    let waited = false;
    f.io.sleep = async (ms) => {
      waited = true;
      return sleep(ms);
    };
    f.io.gh = async (...args) => {
      const reply = await gh(...args);
      if (!waited || !args.at(-1)!.endsWith("/pulls/7")) return reply;
      const live = JSON.parse(reply);
      live.head.sha = head;
      live.base.sha = OLD_BASE;
      live.draft = draft;
      return JSON.stringify(live);
    };
    expect(await runLand(f.io)).toBe(1);
    expect(f.writes).toEqual([]);
    const line = f.outs.find((s) => s.includes('"phase":"outcome"'))!;
    return JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length)).merge.reason;
  };
  expect(await outcome(PUSHED), "PUSH_AND_STALE_BASE").toBe("head-changed");
  expect(await outcome(PUSHED, true), "PUSH_AND_RETURN_TO_DRAFT").toBe("head-changed");
  expect(await outcome(HEAD), "STALE_BASE_ALONE").toBe("refused");
});

test("an author's push during the queue's own writes is recorded as head-changed, never as a refusal", async () => {
  const outcome = async (options: Options, moveAfterFirstWait = false) => {
    const f = fixture({ recordedBase: OLD_BASE, ...options, env: { ...confirmEnv, ...hosted } });
    if (moveAfterFirstWait) {
      const sleep = f.io.sleep;
      f.io.sleep = async (ms) => {
        await f.io.ghWrite("odysseus", "push");
        return sleep(ms);
      };
    }
    expect(await runLand(f.io)).toBe(1);
    expect(f.outs.some((line) => line.includes('"merged":true'))).toBe(false);
    const line = f.outs.find((s) => s.includes('"phase":"outcome"'))!;
    return {
      reason: JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length)).merge.reason,
      error: f.errs.join("\n"),
    };
  };
  const during = "update-branch" as const;
  expect(await outcome({ push: { during } }), "PUSH_REPLACES_REFRESH").toMatchObject({
    reason: "head-changed",
    error: expect.stringContaining("refresh produced unexpected commit"),
  });
  expect(await outcome({ push: { during, refused: true } }), "PUSH_BEFORE_REFRESH").toMatchObject({
    reason: "head-changed",
    error: expect.stringContaining("didn't match current head"),
  });
  expect(
    await outcome({ containsMain: true, push: { during: "push" as never } }, true),
    "PUSH_WHILE_BASE_CATCHES_UP",
  ).toMatchObject({
    reason: "head-changed",
    error: expect.stringContaining("moved while waiting for base metadata"),
  });
  expect(
    await outcome({ recordedBase: BASE, push: { during: "merge", refused: true } }),
    "PUSH_BEFORE_SQUASH",
  ).toMatchObject({
    reason: "head-changed",
    error: expect.stringContaining("didn't match current head"),
  });
  // The queue's own refresh, a wrong tree, a timeout or a failed write is not an author's push.
  expect(await outcome({ refresh: "tampered-tree" }), "WRONG_TREE").toMatchObject({
    reason: "refused",
  });
  expect(await outcome({ refresh: "never-lands" }), "TIMEOUT").toMatchObject({ reason: "refused" });
  expect(await outcome({ containsMain: true }), "BASE_NEVER_CATCHES_UP").toMatchObject({
    reason: "refused",
  });
  const failed = fixture({ recordedBase: OLD_BASE, env: { ...confirmEnv, ...hosted } });
  failed.io.ghWrite = async () => {
    throw new Error("HTTP 502");
  };
  expect(await runLand(failed.io)).toBe(1);
  expect(
    failed.outs.find((s) => s.includes('"phase":"outcome"')),
    "WRITE_FAILED",
  ).toContain('"reason":"refused"');
  expect(failed.errs.join("\n")).toContain("HTTP 502");
});

test("stale-base branch refresh and post-refresh CI appearance waits stay bounded", async () => {
  const stalled = fixture({
    recordedBase: OLD_BASE,
    refresh: "never-lands",
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
  });
  expect(await runLand(stalled.io), "STALLED_UPDATE").toBe(1);
  expect(stalled.errs.join("\n")).toContain(
    `did not complete within ${UPDATE_WAIT_MS / 60_000} minutes`,
  );
  expect(stalled.elapsed()).toBe(UPDATE_WAIT_MS);

  const missingCi = fixture({
    recordedBase: OLD_BASE,
    refresh: "no-ci",
    env: { DRY_RUN: "false", BRAIN_MERGE_TOKEN: "ghs_odysseus" },
  });
  expect(await runLand(missingCi.io), "MISSING_REFRESHED_CI").toBe(1);
  expect(missingCi.errs.join("\n")).toContain(
    `No CI run appeared for refreshed head ${REFRESHED} within ${RUN_APPEAR_WAIT_MS / 60_000} minutes`,
  );
  expect(missingCi.writes.some((args) => args[1] === "merge")).toBe(false);
});

test("a stale-base expedited red-main fix refreshes cleanly, probes main and the refreshed head, and refuses a conflict before declaring", async () => {
  const conflicted = fixture({
    recordedBase: OLD_BASE,
    conflict: true,
    fix: "test",
    red: true,
    env: EXPEDITED,
  });
  expect(await runLand(conflicted.io), "STALE_EXPEDITED_CONFLICT").toBe(1);
  expect(conflicted.writes, "NO_WRITE_ON_CONFLICT").toEqual([]);
  expect(conflicted.published, "NO_DECLARE_ON_CONFLICT").toEqual([]);

  const ok = fixture({
    recordedBase: OLD_BASE,
    fix: "test",
    red: true,
    refresh: "clean",
    env: EXPEDITED,
  });
  expect(await runLand(ok.io), "STALE_EXPEDITED_MERGES").toBe(0);
  expect(ok.writes[0]).toEqual([
    "api",
    "--method",
    "PUT",
    `repos/${REPO}/pulls/7/update-branch`,
    "-f",
    `expected_head_sha=${HEAD}`,
  ]);
  expect(
    ok.writes
      .filter((args) => args[0] === "api" && args.includes("POST"))
      .map((args) => args.find((arg) => arg.startsWith("inputs[sha]="))),
    "PROBES_ON_BASE_AND_REFRESHED",
  ).toEqual([`inputs[sha]=${BASE}`, `inputs[sha]=${REFRESHED}`]);
  expect(ok.writes.at(-1)).toEqual([
    "pr",
    "merge",
    "7",
    "--repo",
    REPO,
    "--squash",
    "--match-head-commit",
    REFRESHED,
  ]);
  expect(JSON.parse(ok.outs[0]!)).toMatchObject({
    merged: true,
    sha: SQUASH,
    head: REFRESHED,
    updatedFrom: HEAD,
    lane: "expedited",
  });
});

test("the workflow records actual admission, reproof and outcome on one opaque request", async () => {
  const env = {
    DRY_RUN: "false",
    BRAIN_MERGE_TOKEN: "ghs_odysseus",
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: OLD_BASE,
    GITHUB_RUN_ID: "33",
    GITHUB_RUN_ATTEMPT: "1",
  };
  const { io, outs } = fixture({ recordedBase: OLD_BASE, core: true, refresh: "clean", env });
  expect(await runLand(io)).toBe(0);
  const events = outs
    .filter((line) => line.startsWith("BRAIN_MERGE_EVENT "))
    .map((line) => JSON.parse(line.slice("BRAIN_MERGE_EVENT ".length)));
  expect(events.map((e) => e.merge.reason)).toEqual(["started", "base-advanced", "merged"]);
  for (const event of events) {
    expect(event.merge).toMatchObject({
      request: "merge-33-1",
      head: HEAD,
      base: OLD_BASE,
      dryRun: false,
    });
    expect(JSON.stringify(event)).not.toContain("ghs_");
  }
  expect(events[1].merge).toMatchObject({ candidateHead: REFRESHED, candidateBase: BASE });
});

const hosted = {
  GITHUB_REPOSITORY: REPO,
  GITHUB_SHA: BASE,
  GITHUB_RUN_ID: "34",
  GITHUB_RUN_ATTEMPT: "1",
};

test.each([
  { current: "feedback" as const, reason: "unknown" },
  { current: "old-base" as const, reason: "unknown" },
])("a new confirmation records the observed mismatch: %j", async ({ current, reason }) => {
  const { io, outs } = fixture({ core: true, current, env: { ...confirmEnv, ...hosted } });
  expect(await runLand(io)).toBe(0);
  expect(outs.filter((s) => s.includes('"phase":"confirmation"'))).toHaveLength(1);
  expect(outs.find((s) => s.includes('"phase":"confirmation"'))).toContain(`"reason":"${reason}"`);
});

async function collected(outs: string[], base = BASE) {
  const dir = mkdtempSync(join(tmpdir(), "ithaca-merge-"));
  const at = new Date(NOW - 30000).toISOString();
  try {
    const api = {
      async json(path: string) {
        if (path.includes("merge.yml/runs"))
          return {
            total_count: 1,
            workflow_runs: [
              {
                id: 34,
                run_attempt: 1,
                event: "workflow_dispatch",
                path: ".github/workflows/merge.yml",
                head_branch: "main",
                head_sha: base,
                created_at: at,
                status: "completed",
                display_title: "Merge of PR 7",
              },
            ],
          };
        return { jobs: [{ id: 340, name: "merge", run_id: 34, run_attempt: 1 }] };
      },
      async log(id: number) {
        expect(id).toBe(340);
        return outs.join("\n");
      },
    };
    expect(
      await collectMergeEvents(api, REPO, dir, at, new Date(NOW + 3600000).toISOString()),
    ).toEqual([]);
    return await Promise.all(
      readdirSync(dir).map((file): Promise<MergeEvent> => Bun.file(join(dir, file)).json()),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The hourly command does not download resource logs. The candidate validation
// step runs only for confirmation, and checks the exact head and base itself.
async function previousCI(id: number, head: string, minutes: number, step: string) {
  const created = new Date(NOW - minutes * 60000).toISOString();
  const end = new Date(NOW - minutes * 60000 + 30000).toISOString();
  const api = {
    async json() {
      return {
        total_count: 1,
        jobs: [
          {
            id: id * 10,
            run_id: id,
            run_attempt: 1,
            name: "changeset",
            status: "completed",
            conclusion: "success",
            started_at: created,
            completed_at: end,
            steps: [
              {
                number: 1,
                name: "Plan affected fast and local checks",
                status: "completed",
                conclusion: "success",
                started_at: created,
                completed_at: end,
              },
              {
                number: 2,
                name: "Validate requested candidate before product proof",
                status: "completed",
                conclusion: step,
                started_at: created,
                completed_at: end,
              },
            ],
          },
        ],
      };
    },
    async log() {
      throw new Error("no metadata log budget");
    },
  };
  return collectAttempt(
    api,
    REPO,
    {
      ...run(id),
      name: "CI",
      head_sha: head,
      head_branch: "ithaca",
      head_repository: { full_name: REPO },
      created_at: created,
      path: ".github/workflows/ci.yml",
    },
    1,
    false,
    new Date(NOW + 3600000).toISOString(),
  );
}

test("a real push after a confirmed head is distinguished from current feedback without relaxing the gate", async () => {
  const { io, outs, writes } = fixture({
    core: true,
    current: "feedback",
    env: { ...confirmEnv, ...hosted },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes.map((args) => args[1])).toEqual(["ready", "ready", "merge"]);
  const events = await collected(outs);
  const old = await previousCI(15, REFRESHED, 10, "success"),
    feedback = await previousCI(17, HEAD, 5, "skipped"),
    fresh = await previousCI(23, HEAD, -1, "success");
  const demand = (...snapshots: (typeof old)[]) => mergeDemand(events, 0, Infinity, snapshots)![0]!;
  expect(demand(fresh, feedback, old)).toMatchObject({
    confirmation: "head-changed",
    previousConfirmation: { head: REFRESHED, run: 15, attempt: 1 },
    outcome: "merged",
  });
  expect(demand(fresh, feedback).confirmation).toBe("unknown");
  const same = await previousCI(16, HEAD, 7, "success");
  expect(demand(old, same, feedback).confirmation).toBe("unknown");
  same.candidate = {
    head: HEAD,
    base: BASE,
    checkout: { sha: SQUASH, tree: PROOF_TREE, parents: [BASE, HEAD] },
  };
  expect(demand(old, same, feedback).confirmation).toBe("other");
  same.candidate.base = OLD_BASE;
  same.candidate.checkout.parents = [OLD_BASE, HEAD];
  expect(demand(old, same, feedback).confirmation).toBe("unknown");
  same.candidate.head = REFRESHED;
  expect(demand(old, same, feedback).confirmation).toBe("unknown");
  const duplicate = structuredClone(old);
  duplicate.jobs[0]!.steps.push(duplicate.jobs[0]!.steps[1]!);
  expect(demand(duplicate, feedback).confirmation).toBe("unknown");
  for (const changed of [
    { prs: [8] },
    { prs: [7, 8] },
    { headRepository: "odysseus/fork" },
    { attribution: "unique branch" },
    { path: ".github/workflows/contract.yml" },
  ]) {
    expect(demand({ ...old, run: { ...old.run, ...changed } }, feedback).confirmation).toBe(
      "unknown",
    );
  }
  expect(
    demand({ ...old, context: { head: REFRESHED, cadence: "feedback", global: false } }, feedback)
      .confirmation,
  ).toBe("unknown");
  expect(demand(old, { ...same, jobs: [] }, feedback).confirmation).toBe("unknown");
});

test.each([false, true])(
  "expedited requests record successful and refused fresh proof after refresh=%j",
  async (refresh) => {
    const base = refresh ? OLD_BASE : BASE;
    for (const headProbe of ["success", "failure"] as const) {
      const { io, outs } = fixture({
        fix: "test",
        red: true,
        headProbe,
        ...(refresh ? { recordedBase: OLD_BASE, refresh: "clean" } : {}),
        env: { ...EXPEDITED, ...hosted, GITHUB_SHA: base },
      });
      expect(await runLand(io)).toBe(headProbe === "success" ? 0 : 1);
      expect(outs.filter((s) => s.includes('"phase":"confirmation"'))).toHaveLength(1);
      const events = await collected(outs, base);
      const row = mergeDemand(events, 0, Infinity)![0]!;
      expect(row).toMatchObject({
        head: HEAD,
        base,
        candidateHead: refresh ? REFRESHED : HEAD,
        candidateBase: BASE,
        confirmation: refresh ? "base-advanced" : "other",
        outcome: headProbe === "success" ? "merged" : "refused",
      });
      expect(row.confirmationAt).toBe(events.find((e) => e.merge.phase === "confirmation")!.at);
    }
  },
);

test("dry runs, kept proof and failed ready writes never report a fresh confirmation", async () => {
  for (const expedited of [false, true]) {
    const options: Options = expedited
      ? { fix: "test", red: true }
      : { core: true, current: "feedback" };
    const env = { ...(expedited ? EXPEDITED : confirmEnv), ...hosted };
    const dry = fixture({ ...options, env: { ...env, DRY_RUN: "true" } });
    expect(await runLand(dry.io)).toBe(0);
    const failed = fixture({ ...options, env });
    const write = failed.io.ghWrite;
    failed.io.ghWrite = async (...args) => {
      if (args[1] === "ready" && !args.includes("--undo")) throw new Error("ready refused");
      return write(...args);
    };
    expect(await runLand(failed.io)).toBe(1);
    expect(failed.errs.join(" ")).toContain("ready refused");
    for (const result of [dry, failed])
      expect(result.outs.some((s) => s.includes('"phase":"confirmation"'))).toBe(false);
  }
  const kept = fixture({ core: true, current: "passed", env: { ...confirmEnv, ...hosted } });
  expect(await runLand(kept.io)).toBe(0);
  expect(kept.outs.some((s) => s.includes('"phase":"confirmation"'))).toBe(false);
});

test.each([false, true])(
  "a refreshed main base requires observed ancestry for advancement, expedited=%j",
  async (expedited) => {
    const { io, outs } = fixture({
      recordedBase: OLD_BASE,
      refresh: "clean",
      ...(expedited ? { fix: "test", red: true } : { core: true }),
      env: { ...(expedited ? EXPEDITED : confirmEnv), ...hosted, GITHUB_SHA: OLD_BASE },
    });
    const original = io.store();
    let checks = 0;
    io.store = () => ({
      ...original,
      git(args: string[]) {
        if (
          args[0] === "merge-base" &&
          args[1] === "--is-ancestor" &&
          args[2] === OLD_BASE &&
          args[3] === BASE
        ) {
          checks++;
          throw new Error("prior main tip is not an ancestor");
        }
        return original.git(args);
      },
    });
    expect(await runLand(io)).toBe(0);
    const events = await collected(outs, OLD_BASE);
    // The queue's own refresh made the new head. The dispatched head's earlier
    // confirmation cannot turn missing base history into an author's push.
    const prior = await previousCI(15, HEAD, 10, "success");
    for (const snapshots of [[], [prior]])
      expect(mergeDemand(events, 0, Infinity, snapshots)![0]).toMatchObject({
        confirmation: "unknown",
        head: HEAD,
        candidateHead: REFRESHED,
        candidateBase: BASE,
        previousConfirmation: snapshots.length ? { head: HEAD, run: 15 } : null,
        outcome: "merged",
      });
    expect(checks).toBe(1);
  },
);

test.each([false, true])(
  "a fast-lane draft made ready for its merge records that ready request, refresh=%j",
  async (refresh) => {
    const options: Options = refresh ? { recordedBase: OLD_BASE, refresh: "clean" } : {};
    const base = refresh ? OLD_BASE : BASE;
    const env = {
      ...hosted,
      DRY_RUN: "false",
      BRAIN_MERGE_TOKEN: "ghs_odysseus",
      GITHUB_SHA: base,
    };
    const { io, outs, writes } = fixture({ ...options, env });
    expect(await runLand(io)).toBe(0);
    expect(writes.filter((args) => args[1] === "ready")).toHaveLength(1);
    const demand = mergeDemand(await collected(outs, base), 0, Infinity)![0]!;
    // Readiness was needed because the PR was a draft, whatever the refresh did.
    expect(demand, "DRAFT_READY_REQUEST_RECORDED").toMatchObject({
      confirmation: "other",
      confirmationAt: expect.any(String),
      candidateHead: refresh ? REFRESHED : HEAD,
      outcome: "merged",
    });
    const failed = fixture({ ...options, env });
    const write = failed.io.ghWrite;
    failed.io.ghWrite = async (...args) => {
      if (args[1] === "ready") throw new Error("ready refused");
      return write(...args);
    };
    expect(await runLand(failed.io)).toBe(1);
    const dry = fixture({ ...options, env: { ...env, DRY_RUN: "true" } });
    expect(await runLand(dry.io)).toBe(0);
    const ready = fixture({ ...options, current: "passed", env });
    if (!refresh) expect(await runLand(ready.io)).toBe(0);
    for (const none of [failed, dry, ready])
      expect(none.outs.some((s) => s.includes('"phase":"confirmation"'))).toBe(false);
  },
);

test("a second ready request in one attempt keeps the first reason and a readable log", async () => {
  // Someone converts the PR back to draft between proof verification and the merge.
  const { io, outs, writes } = fixture({
    recordedBase: OLD_BASE,
    core: true,
    refresh: "clean",
    draftAfterProof: true,
    env: { ...confirmEnv, ...hosted, GITHUB_SHA: OLD_BASE },
  });
  expect(await runLand(io)).toBe(0);
  expect(writes.filter((args) => args[1] === "ready")).toHaveLength(2);
  expect(outs.filter((s) => s.includes('"phase":"confirmation"'))).toHaveLength(1);
  expect(mergeDemand(await collected(outs, OLD_BASE), 0, Infinity)![0]).toMatchObject({
    confirmation: "base-advanced",
    outcome: "merged",
  });
});

/**
 * #6116 (#6105 review F5): the token-count instrument's capture half starts
 * the real Claude CLI against a loopback model, so it runs as a child, the
 * isolated capture entry, and only the count_tokens half, which needs the
 * network, runs in the instrument's own process. Proved without starting a
 * process: the instrument's source is read, and its capture child is a spawn
 * that only records. That the capture entry enters its isolation first is
 * `measure-claude-runtime.test.ts`'s entry table.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import ts from "typescript";
import { countSurfaceTokens } from "../measure/measure-turn-surface-tokens.ts";

const INSTRUMENT = join(import.meta.dir, "../measure/measure-turn-surface-tokens.ts");
const CAPTURE_ENTRY = join(import.meta.dir, "../measure/capture-turn-surface.ts");
const KEY = "offline-fixture-key";

/**
 * Every place the instrument's source names `captureSurface`, which starts the
 * CLI in the calling process. Read, not run: on a tree that still called it,
 * calling the instrument would start the real CLI here, outside any isolation.
 */
function inProcessCaptures(): string[] {
  const text = readFileSync(INSTRUMENT, "utf8");
  const source = ts.createSourceFile(INSTRUMENT, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "captureSurface")
      found.push(node.parent.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** A captured main request with every group the count attributes, in the Odysseus world. */
const REQUEST = {
  model: "claude-sonnet-5-5",
  system: [{ type: "text", text: "You keep the ship's log for the voyage to Ithaca." }],
  tools: [
    { name: "Read", description: "Read a file." },
    { name: "mcp__brain__search", description: "Search the brain." },
    { name: "mcp__brain-ui__show", description: "Show a card." },
  ],
  messages: [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "The following deferred tools are now available via ToolSearch.\nWebFetch\nmcp__brain__get\n\nUse ToolSearch to load one.",
        },
        {
          type: "text",
          text: "The following skills are available for use with the Skill tool:\n\n- chart-course: plan the next leg\n\n<total_tokens>9</total_tokens>",
        },
        { type: "text", text: "Explain what a mast does." },
      ],
    },
  ],
};
const RUNTIME = { agentSdk: "0.0.0-fixture", claudeCode: "0.0.0-fixture" };

interface Child {
  argv: string[];
  env: Record<string, string | undefined>;
  /** How many count requests had been sent when the child started. */
  countedBefore: number;
}

/**
 * The instrument's host, with a spawn that records the capture child and,
 * as the real entry would, writes `wrote` to the `--out` path before it exits
 * with `status`. Its fetch records every count request.
 */
function instrument(child: { status?: number; wrote?: unknown } = {}) {
  const children: Child[] = [];
  const counted: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const host = {
    env: { PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: KEY, BRAIN_LIVE_EVAL: "587" },
    spawn: async (argv: string[], env: Record<string, string | undefined>) => {
      children.push({ argv, env, countedBefore: counted.length });
      const out = argv[argv.indexOf("--out") + 1]!;
      if (child.wrote !== undefined) writeFileSync(out, JSON.stringify(child.wrote));
      return child.status ?? 0;
    },
  };
  const tokens = [10, 25, 44, 100, 120];
  const doFetch = async (url: string, init: RequestInit) => {
    counted.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    return Response.json({ input_tokens: tokens[counted.length - 1] });
  };
  return {
    children,
    counted,
    run: () =>
      countSurfaceTokens(KEY, doFetch, host).then(
        (report) => report,
        (error: Error) => error,
      ),
  };
}

const CAPTURED = {
  evidence: "offline-installed-cli-serialization",
  runtime: RUNTIME,
  request: REQUEST,
};

test("the token count never captures the surface in its own process", () => {
  expect(inProcessCaptures(), "TOKENS_NEVER_CAPTURES_IN_PROCESS").toEqual([]);
});

test("the capture runs as the isolated entry's child, without the key, and the count after it, outside", async () => {
  expect(inProcessCaptures(), "TOKENS_NEVER_CAPTURES_IN_PROCESS").toEqual([]);
  const run = instrument({ wrote: CAPTURED });
  const report = await run.run();
  expect(report instanceof Error ? report.message : null, "COUNT_COMPLETES").toBeNull();
  expect(run.children, "ONE_CAPTURE_CHILD").toHaveLength(1);
  const [child] = run.children;
  expect(child!.argv.slice(0, -1), "CAPTURE_CHILD_IS_THE_ISOLATED_ENTRY").toEqual([
    process.execPath,
    "--no-env-file",
    CAPTURE_ENTRY,
    "--token-count",
    "--out",
  ]);
  expect(child!.env.ANTHROPIC_API_KEY, "CAPTURE_CHILD_IS_HANDED_NO_KEY").toBeUndefined();
  expect(child!.env.PATH, "CAPTURE_CHILD_KEEPS_THE_REST_OF_ITS_ENVIRONMENT").toBe("/usr/bin:/bin");
  expect(child!.countedBefore, "NOTHING_COUNTED_BEFORE_THE_CAPTURE_ENDS").toBe(0);
  expect(
    run.counted.map((request) => [request.url, request.headers["x-api-key"]]),
    "COUNT_RUNS_HERE_WITH_THE_KEY",
  ).toEqual(Array(5).fill(["https://api.anthropic.com/v1/messages/count_tokens", KEY]));
  const counted = report as Exclude<typeof report, Error>;
  expect(counted.observedRequestSha, "COUNTS_THE_CHILDS_CAPTURE").toBe(
    createHash("sha256").update(JSON.stringify(REQUEST)).digest("hex"),
  );
  expect(counted.runtime, "REPORTS_THE_CHILDS_RUNTIME").toEqual(RUNTIME);
  expect(
    counted.rows.map((row) => row.marginalTokens),
    "ROWS_FROM_THE_COUNT",
  ).toEqual([10, 15, 19, 56, 20]);
  expect(existsSync(dirname(child!.argv.at(-1)!)), "CAPTURE_SCRATCH_REMOVED").toBe(false);
});

test.each([
  ["refuses to measure", { status: 2 }, "The isolated surface capture exited 2"],
  ["fails", { status: 1, wrote: CAPTURED }, "The isolated surface capture exited 1"],
  ["ends without a capture", { status: 0 }, "The isolated surface capture wrote no request"],
  [
    "writes something else",
    { status: 0, wrote: { evidence: "offline-installed-cli-serialization" } },
    "The isolated surface capture wrote no request",
  ],
] as const)(
  "a capture child that %s stops the count before any request",
  async (_name, child, cause) => {
    expect(inProcessCaptures(), "TOKENS_NEVER_CAPTURES_IN_PROCESS").toEqual([]);
    const run = instrument(child);
    const outcome = await run.run();
    expect(
      outcome instanceof Error ? outcome.message : null,
      "FAILED_CAPTURE_SAYS_WHY",
    ).toStartWith(cause);
    expect(run.counted, "FAILED_CAPTURE_COUNTS_NOTHING").toEqual([]);
    expect(existsSync(dirname(run.children[0]!.argv.at(-1)!)), "CAPTURE_SCRATCH_REMOVED").toBe(
      false,
    );
  },
);

test("the capture entry's --token-count captures what the instrument counts", async () => {
  // Imported here, not above: these exports are what the entry adds for the instrument.
  const { surfaceCaptureArgs, tokenCountControl } =
    await import("../measure/capture-turn-surface.ts");
  expect(
    surfaceCaptureArgs(["--token-count", "--out", "/tmp/ithaca.json"]),
    "TOKEN_COUNT_MODE",
  ).toEqual({ out: "/tmp/ithaca.json", tokenCount: true });
  expect(surfaceCaptureArgs(["--out", "/tmp/ithaca.json"]), "PLAIN_MODE").toEqual({
    out: "/tmp/ithaca.json",
    tokenCount: false,
  });
  for (const args of [
    [],
    ["--out"],
    ["--token-count"],
    ["--out", "a", "b"],
    ["--corpus", "--out", "a"],
  ])
    expect(() => surfaceCaptureArgs(args), `USAGE_REFUSED ${args.join(" ")}`).toThrow("usage:");
  const control = tokenCountControl();
  expect(control.corpus, "TOKEN_COUNT_CAPTURES_THE_CORPUS").toBe(true);
  expect(await control.decision, "TOKEN_COUNT_CAPTURES_ONE_BASELINE_TURN").toEqual({
    arm: "baseline",
    routed: false,
    tools: [],
    skills: [],
  });
});

/** Current-arm runs use each scenario's own product path and scorer. No other arm may call a provider. */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { repo, sha256, verifiedBytes, type Scenario } from "./catalog";
import { confine, confined } from "./isolation";
import { pendingSummaries, singleSummary } from "./receipt";
export { singleSummary } from "./receipt";
import { canonical, importResult } from "./results";
import { incomplete, reserve, type Cell, type Dispatch, type Receipt } from "./matrix";

type Env = Record<string, string | undefined>;
type Current = NonNullable<Receipt["current"]>;
const metadata = (dir: string) => join(dir, "invocation.json");
const log = (dir: string) => join(dir, "invocations.jsonl");
const stopped = (dir: string) => join(dir, "stopped");
const stop = (dir: string, reason: string) => {
  if (!existsSync(stopped(dir))) writeFileSync(stopped(dir), reason, { flag: "wx" });
};
const counts = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const supported = (cell: Cell) =>
  cell.target.credentialEnv === "CLAUDE_CODE_OAUTH_TOKEN" &&
  cell.target.provider === "claude" &&
  cell.target.endpoint === "https://api.anthropic.com" &&
  /^claude-[a-z0-9-]+$/.test(cell.target.model);
export const subscriptions = [839, 842, 843, 844, 845, 846, 847, 849, 850, 1416, 1593];
function authorization(cell: Cell, env: Env) {
  if (!supported(cell)) return "Unsupported subscription target";
  if (!env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return "Missing target credential";
  if (
    !env.EVAL_USAGE_FILE ||
    !cell.target.maxAttemptUsd ||
    env.EVAL_AUTHORIZED_ISSUE !== String(cell.issue) ||
    !env.EVAL_AUTHORIZED_MODELS?.split(",").includes(cell.target.model) ||
    env.EVAL_SUBSCRIPTION_STATUS !== "available-no-overage" ||
    !counts(Number(env.EVAL_SUBSCRIPTION_LIMIT))
  )
    return "Missing subscription authorization or allowance";
  return null;
}
function args(issue: number, dir: string) {
  switch (issue) {
    case 839:
      return ["current-only"];
    case 1593:
      return ["measure"];
    case 843:
      return ["--run"];
    case 844:
      return ["run", "--scratch", dir];
    case 1416:
      return ["--live", "--scratch", dir, "--output", join(dir, "intermediate.json")];
    default:
      return [];
  }
}
function runtime(issue: number, env: Env, dir: string) {
  if (issue !== 845 && issue !== 849) return;
  if (!env.EVAL_RUNTIME) return "Independent product runtime required";
  const runtime = realpathSync(env.EVAL_RUNTIME);
  const external = (path: string) => relative(repo, realpathSync(path)).startsWith("../");
  const cli = join(runtime, "packages/core/src/cli/brain.ts");
  if (!external(runtime) || !existsSync(cli) || !external(cli))
    return "Invalid external product runtime";
  if (issue === 845) {
    // The disposable brains resolve this configured module by package name. Supply the
    // fingerprinted runtime's own copy. Bun must never fetch or reuse a cached package.
    const name = "@schlessera/brain-module-jobs";
    const source = join(runtime, "packages/module-jobs");
    const within = (path: string) => !relative(runtime, realpathSync(path)).startsWith("..");
    const scope = join(runtime, "node_modules/@schlessera");
    if (
      !existsSync(join(source, "package.json")) ||
      !within(source) ||
      !existsSync(scope) ||
      !readdirSync(scope).every((name) => within(join(scope, name)))
    )
      return "Invalid external product runtime";
    const link = join(dir, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    if (!existsSync(link)) symlinkSync(realpathSync(source), link);
    let entry: string | null = null;
    try {
      entry = realpathSync(Bun.resolveSync(name + "/module", dir));
    } catch {
      // An unresolved module is refused below.
    }
    if (!entry || relative(realpathSync(source), entry).startsWith(".."))
      return "Invalid external product runtime";
    // Use the independently installed product. The skill may invoke only the four fixture commands.
    writeFileSync(
      join(dir, "bin/brain"),
      [
        "#!/bin/sh",
        'case "$*" in "config check --json"|"config get modules.@schlessera/brain-module-jobs"|"jobs pipeline"|"jobs pipeline --json") ;; *) exit 2 ;; esac',
        'exec bun --no-install "$EVAL_RUNTIME/packages/core/src/cli/brain.ts" "$@"',
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
  }
}

// Bind actual executable bytes without starting a CLI, disclosing local paths
// or recording a guessed version. Include the separately installed product.
function dependencies(issue: number, env: Env) {
  const binary = (name: string) => {
    const file = Bun.which(name, { PATH: env.PATH });
    return file ? sha256(readFileSync(file)) : null;
  };
  const runtime = env.EVAL_RUNTIME;
  const product: string[][] = [];
  if ((issue === 845 || issue === 849) && runtime && existsSync(runtime)) {
    const files = [
      "bun.lock",
      "package.json",
      "packages/*/package.json",
      "packages/*/src/**/*.{ts,tsx,json,js}",
      "packages/*/skills/**/*.md",
    ]
      .flatMap((pattern) => Array.from(new Bun.Glob(pattern).scanSync({ cwd: runtime })))
      .sort();
    for (const file of files) product.push([file, sha256(readFileSync(join(runtime, file)))]);
  }
  return sha256(
    canonical({
      claude: binary("claude"),
      bun: binary("bun"),
      ...(confined.includes(issue) ? { bwrap: binary("bwrap") } : {}),
      product,
    }),
  );
}
export function subscriptionDispatch(home: Scenario, env: Env | null): Dispatch {
  const set = home.sets[0];
  const baseline = set.records.find((r) => r.path.endsWith("/results-2026-10-11.json"))!;
  const source = JSON.parse(verifiedBytes(baseline).toString());
  const arm = set.issue === 847 ? "skill" : set.issue === 1416 ? "sonnet" : "current";
  const historical = source.rows ?? source.runs ?? source.results;
  const cases = [
    ...new Set<string>(
      historical
        .filter((r: { arm: string }) => r.arm === arm)
        .map((r: { id?: string; case?: string }) => r.id ?? r.case),
    ),
  ].sort();
  const controls = importResult(home, set, baseline)
    .filter((r) => r.identity.arm !== arm)
    .map((r) => r.id);
  const dispatch: Dispatch = async (cell, dir, signal) => {
    if (!supported(cell) || cell.issue !== set.issue)
      return incomplete("Unsupported subscription target", "unavailable");
    const error = env && authorization(cell, env);
    if (error) return incomplete(error, "unavailable");
    if (!relative(repo, realpathSync(dir)).startsWith("../"))
      return incomplete("External evaluation scratch required");
    const current: Current = {
      cases,
      controls,
      source: baseline.sha256,
      calls: [],
      rows: [],
      summary: null,
      reviewPending: null,
    };
    const fail = (reason: string, status: "partial" | "unavailable" = "partial") => ({
      ...incomplete(reason, status),
      current,
    });
    const cli = env ? Bun.which("claude", { PATH: env.PATH }) : null;
    if (env && !cli) return fail("Subscription CLI unavailable", "unavailable");
    for (const folder of ["bin", "home", "tmp"]) mkdirSync(join(dir, folder), { recursive: true });
    const unavailable = env && runtime(cell.issue, env, dir);
    if (unavailable) return fail(unavailable, "unavailable");
    let bwrap: string | null = null;
    if (env && confined.includes(cell.issue)) {
      // Prove the namespace works before taking the lock or reserving any allowance.
      bwrap = Bun.which("bwrap", { PATH: env.PATH });
      const probe = join(dir, "isolation");
      mkdirSync(probe, { recursive: true });
      try {
        const executables = [cli!, Bun.which("bun", { PATH: env.PATH })!];
        const check = Bun.spawnSync(
          [...confine({ bwrap: bwrap!, dir, cwd: probe, executables }), "/bin/sh", "-c", "exit 0"],
          { env: { PATH: env.PATH }, stdin: "ignore", timeout: 30_000 },
        );
        if (check.exitCode !== 0) throw Error("Namespace unavailable");
      } catch {
        return fail("Filesystem isolation unavailable", "unavailable");
      }
    }
    const ledger = env ? realpathSync(env.EVAL_USAGE_FILE!) : null;
    if (ledger && !relative(repo, ledger).startsWith("../"))
      return fail("Use a shared external ledger", "unavailable");
    const lock = ledger + ".subscription";
    if (ledger) {
      try {
        mkdirSync(lock);
      } catch {
        return fail("Subscription in use or unresolved");
      }
    }
    try {
      writeFileSync(metadata(dir), canonical({ cell, plan: !env, cli, bwrap, cases, ledger }), {
        flag: "wx",
      });
      const childEnv: Env = {
        PATH: env?.PATH ?? process.env.PATH,
        HOME: join(dir, "home"),
        TMPDIR: join(dir, "tmp"),
        EVAL_SCRATCH: dir,
        LEAN_SCRATCH: dir,
        LEAN_RESULTS: join(dir, "intermediate.json"),
        EVAL_CLAUDE_MODEL: cell.target.model,
        EVAL_CLAUDE_WORKERS: "1",
        EVAL_CLAUDE_WIDTH: "1",
        EVAL_CLAUDE_CONCURRENCY: "1",
      };
      for (const key of [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "EVAL_AUTHORIZED_ISSUE",
        "EVAL_AUTHORIZED_MODELS",
        "EVAL_SUBSCRIPTION_STATUS",
        "EVAL_SUBSCRIPTION_LIMIT",
        "EVAL_RUNTIME",
        "EVAL_USAGE_FILE",
      ])
        if (env?.[key]) childEnv[key] = env[key];
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--no-install",
          set.harness,
          ...args(cell.issue, dir),
          "--matrix-current",
        ],
        {
          env: childEnv,
          cwd: repo,
          stdin: "ignore",
          stdout: Bun.file(join(dir, "stdout")),
          stderr: Bun.file(join(dir, "stderr")),
          detached: true,
        },
      );
      const cancel = () => {
        stop(dir, "cancelled");
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill();
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      const code = await child.exited;
      signal.removeEventListener("abort", cancel);
      if (existsSync(log(dir)))
        current.calls = readFileSync(log(dir), "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
      if (existsSync(join(dir, "current.json"))) {
        const measured = await Bun.file(join(dir, "current.json")).json();
        current.rows = measured.rows;
        // A single repetition is not agreement evidence.
        if (measured.summary) current.summary = singleSummary(measured.summary);
      }
      if (existsSync(stopped(dir))) return fail(readFileSync(stopped(dir), "utf8"));
      if (code !== 0 || !existsSync(join(dir, "cases.json")))
        return fail("Current-arm harness failed");
      if (!env) return fail("Planned current arm only", "unavailable");
      const rows = current.rows;
      if (
        current.calls.length < cases.length * (cell.issue === 842 ? 2 : 1) ||
        canonical(rows.map((r) => r.id ?? r.case).sort()) !== canonical(cases) ||
        rows.some(
          (r) =>
            (r.rep ?? r.repetition) !== cell.rep ||
            (cell.issue === 1416 ? !String(r.arm).endsWith("-rerun") : r.arm !== arm),
        )
      )
        return fail("Incomplete current arm");
      if (
        rows.some(
          (r) =>
            r.invalid ||
            r.leak ||
            r.error ||
            r.verdict === "invalid" ||
            r.observation?.invalid ||
            r.score?.invalid ||
            r.access?.length,
        )
      )
        return fail("Invalid current-arm response");
      current.reviewPending =
        cell.issue === 1416
          ? rows.length
          : cell.issue === 850
            ? pendingSummaries(rows).length
            : rows.filter((r) => r.observation?.pendingSemanticReview).length;
      return {
        status: "complete",
        current,
        observedEffort: null,
        reason: null,
        samples: [],
        runIds: [],
      };
    } finally {
      if (ledger) rmSync(lock, { recursive: true });
    }
  };
  if (env) dispatch.dependencies = () => dependencies(set.issue, env);
  return dispatch;
}

const exhausted =
  /usage limit|hit your limit|out of extra usage|insufficient credit|overage|rate.limit|too many requests/i;
/** The session may keep requesting after any of these events. Never wait for its result. */
function usageStop(event: any) {
  const info = event?.rate_limit_info;
  return (
    info?.isUsingOverage === true ||
    info?.overageInUse === true ||
    info?.rateLimitType === "overage" ||
    info?.status === "rejected" ||
    ["rate_limit", "billing_error"].includes(event?.error) ||
    (event?.type === "result" &&
      exhausted.test(
        (event.is_error ? String(event.result ?? "") : "") + JSON.stringify(event.errors ?? []),
      ))
  );
}
// A single CLI invocation, including a retry, must reserve before starting.
// Store counts outside the transcript and never pass provider API billing settings.
async function invoke(dir: string, argv: string[]) {
  const { cell, cli, bwrap, ledger, plan } = (await Bun.file(metadata(dir)).json()) as {
    cell: Cell;
    cli: string;
    bwrap: string | null;
    ledger: string;
    plan: boolean;
  };
  const env = process.env;
  if (
    plan ||
    !cli ||
    existsSync(stopped(dir)) ||
    !existsSync(ledger + ".subscription") ||
    authorization(cell, env) ||
    !argv.includes("--model") ||
    argv[argv.indexOf("--model") + 1] !== cell.target.model ||
    argv.includes("--effort")
  )
    throw Error("Subscription invocation refused");
  // Read usage while the session runs, then give the harness the format it asked for.
  const format = argv.indexOf("--output-format") + 1;
  const requested = argv[format];
  if (!format || !["json", "stream-json"].includes(requested))
    throw Error("Unsupported subscription output");
  const verbose = argv.includes("--verbose");
  const command = argv.with(format, "stream-json");
  if (!verbose) command.push("--verbose");
  const isolation = confined.includes(cell.issue)
    ? confine({
        bwrap: bwrap!,
        dir,
        cwd: process.cwd(),
        executables: [cli, Bun.which("bun", { PATH: env.PATH })!],
      })
    : [];
  reserve(
    ledger,
    cell.issue,
    cell.target.model,
    cell.target.maxAttemptUsd!,
    Number(env.EVAL_SUBSCRIPTION_LIMIT),
  );
  const start = performance.now();
  const proc = Bun.spawn(
    [
      ...isolation,
      cli,
      ...(cell.effort === "default" ? [] : ["--effort", cell.effort]),
      ...command,
    ],
    {
      env: {
        PATH: env.PATH,
        HOME: env.HOME,
        TMPDIR: env.TMPDIR,
        CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN,
        BRAIN_ROOT: env.BRAIN_ROOT,
        EVAL_RUNTIME: env.EVAL_RUNTIME,
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      },
      stdin: "inherit",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const readers = [proc.stdout.getReader(), proc.stderr.getReader()];
  // A tool process can outlive the CLI and hold its pipes open. Release them on every stop.
  const interrupt = (reason: string) => {
    stop(dir, reason);
    proc.kill("SIGKILL");
    for (const reader of readers) reader.cancel().catch(() => {});
  };
  const timer = setTimeout(() => interrupt("timeout"), cell.timeoutMs);
  const events: any[] = [];
  const receive = (line: string) => {
    if (!line.trim() || existsSync(stopped(dir))) return;
    try {
      events.push(JSON.parse(line));
    } catch {
      return interrupt("Invalid subscription response");
    }
    if (usageStop(events.at(-1))) interrupt("Subscription limit or active overage");
  };
  async function read(index: number, line?: (text: string) => void) {
    const decoder = new TextDecoder();
    let text = "";
    let from = 0;
    for (;;) {
      const { done, value } = await readers[index].read();
      text += value ? decoder.decode(value, { stream: true }) : decoder.decode();
      if (line)
        for (let end; (end = text.indexOf("\n", from)) !== -1; from = end + 1)
          line(text.slice(from, end));
      if (done) {
        line?.(text.slice(from));
        return text;
      }
    }
  }
  const [out, err, code] = await Promise.all([read(0, receive), read(1), proc.exited]);
  clearTimeout(timer);
  const result = events.findLast((e) => e?.type === "result");
  if (exhausted.test(err)) stop(dir, "Subscription limit or active overage");
  else if (code || !result || result.is_error) stop(dir, "Invalid subscription response");
  const reported = [
    ...new Set([
      ...Object.keys(result?.modelUsage ?? {}),
      ...events.flatMap((e) =>
        e?.type === "assistant" && typeof e.message?.model === "string" ? [e.message.model] : [],
      ),
    ]),
  ].filter((v): v is string => typeof v === "string" && !!v.trim());
  // Compare the exact names, then keep trimmed ones so malformed evidence survives.
  if (reported.length && !reported.includes(cell.target.model)) stop(dir, "wrong_model");
  const models = [...new Set(reported.map((name) => name.trim()))];
  appendFileSync(
    log(dir),
    JSON.stringify({
      models,
      inputTokens: counts(result?.usage?.input_tokens),
      outputTokens: counts(result?.usage?.output_tokens),
      latencyMs: performance.now() - start,
      outcome: existsSync(stopped(dir)) ? readFileSync(stopped(dir), "utf8") : "answered",
    }) + "\n",
  );
  if (existsSync(stopped(dir))) throw Error("Subscription stopped");
  process.stdout.write(
    requested === "stream-json" ? out : JSON.stringify(verbose ? events : result) + "\n",
  );
  process.stderr.write(err);
}
if (import.meta.main) {
  const [mode, dir, ...argv] = process.argv.slice(2);
  if (mode !== "--invoke" || !dir) throw Error("Use the matrix runner");
  try {
    await invoke(dir, argv);
  } catch {
    stop(dir, "Subscription allowance or dispatch unavailable");
    console.error("Subscription usage limit or failed dispatch");
    process.exitCode = 1;
  }
}

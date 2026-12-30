import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repo } from "../evals/catalog";
import { matrix, type Plan } from "../evals/matrix";
import { scenarioDispatch } from "../evals/scenario";
import { subscriptionStub } from "./eval-fixtures";

const model = "claude-ithaca-5";
const jobs: string[] = [];
afterEach(() => {
  for (const path of jobs.splice(0)) rmSync(path, { recursive: true, force: true });
});
function setup(issue: number) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "subscription-")));
  jobs.push(dir);
  const ledger = join(dir, "usage.jsonl");
  writeFileSync(ledger, "");
  const input: Plan = {
    issue,
    measurement: "Ithaca",
    protocol: "current-v1",
    rubric: "scenario",
    revision: "one",
    concurrency: 1,
    repetitions: 1,
    efforts: ["high"],
    targets: [
      {
        provider: "claude",
        model,
        endpoint: "https://api.anthropic.com",
        credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
        maxAttemptUsd: 0.01,
      },
    ],
  };
  const stub = subscriptionStub(dir, ledger, model, issue);
  const run = async (env: Record<string, string> = {}, plan: Partial<Plan> = {}) => {
    const p = { ...input, ...plan };
    const send = () => Promise.reject(Error("No provider"));
    const { report } = await matrix(
      p,
      dir,
      "stub",
      scenarioDispatch(p, { env: { ...stub.env, ...env }, send }),
    );
    return report.rows[0];
  };
  return { dir, ledger, run, ...stub };
}
const overage = { type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } };

for (const [name, event] of Object.entries({
  overage,
  "overage in use": { type: "rate_limit_event", rate_limit_info: { overageInUse: true } },
  "rejected limit": { type: "rate_limit_event", rate_limit_info: { status: "rejected" } },
  "limited assistant": { type: "assistant", error: "rate_limit", message: {} },
  "billing retry": { type: "system", subtype: "api_retry", error: "billing_error" },
}))
  test(`${name} interrupts a running session before its next request`, async () => {
    const { dir, run, script, emit } = setup(843);
    script([
      emit(event),
      // A later agent turn. The interrupted session must never reach it.
      "sleep 6",
      "touch '" + join(dir, "requested") + "'",
      emit({ type: "result", is_error: false, structured_output: { label: "unknown" } }),
    ]);
    const row = await run();
    expect(existsSync(join(dir, "requested"))).toBe(false);
    expect(row.reason).toBe("Subscription limit or active overage");
    expect(row.current?.calls).toHaveLength(1);
  });

test("a harness gets its requested format while the session streams for the usage check", async () => {
  const { dir, run, script, emit } = setup(843);
  script([
    `echo "$*" >> '${join(dir, "arguments")}'`,
    emit({ type: "system", subtype: "init" }),
    emit({
      type: "result",
      is_error: false,
      structured_output: { label: "unknown", conflicts: [] },
      modelUsage: { [model]: {} },
      usage: { input_tokens: 40, output_tokens: 8 },
    }),
  ]);
  const row = await run();
  expect(row.reason).toBeNull();
  expect(row.current?.rows.every((r) => r.label === "unknown" && !r.invalid)).toBe(true);
  const commands = readFileSync(join(dir, "arguments"), "utf8").trim().split("\n--effort ");
  expect(commands).toHaveLength(32);
  expect(commands.every((c) => /--output-format stream-json .*--verbose/s.test(c))).toBe(true);
});

test("a padded model name keeps the call evidence and stops the session", async () => {
  const { run, stub } = setup(843);
  stub({
    type: "result",
    is_error: false,
    structured_output: { label: "unknown", conflicts: [] },
    modelUsage: { [` ${model} `]: {} },
    usage: { input_tokens: 40, output_tokens: 8 },
  });
  const row = await run();
  expect(row.reason).toBe("wrong_model");
  expect(row.current?.calls).toMatchObject([{ models: [model], inputTokens: 40 }]);
});

test("a timeout does not wait for a tool process holding the session output open", async () => {
  const { dir, run, script, emit } = setup(843);
  script([
    `(sleep 8; touch '${join(dir, "late")}') &`,
    emit({ type: "result", is_error: false, structured_output: { label: "unknown" } }),
  ]);
  const row = await run({}, { timeoutMs: 500 });
  expect(existsSync(join(dir, "late"))).toBe(false);
  expect(row.reason).toBe("timeout");
});

/** An independent installation: copied product sources, individually linked third-party packages. */
function installation(dir: string) {
  const runtime = join(dir, "installed");
  for (const file of ["package.json", "bun.lock"]) {
    mkdirSync(runtime, { recursive: true });
    cpSync(join(repo, file), join(runtime, file));
  }
  for (const name of readdirSync(join(repo, "packages")))
    for (const part of ["package.json", "src", "skills"]) {
      const from = join(repo, "packages", name, part);
      if (existsSync(from))
        cpSync(from, join(runtime, "packages", name, part), { recursive: true });
    }
  const modules = join(repo, "node_modules");
  for (const name of readdirSync(modules)) {
    if (name.startsWith(".")) continue;
    const scoped = name.startsWith("@");
    for (const part of scoped ? readdirSync(join(modules, name)) : [""]) {
      const link = join(runtime, "node_modules", name, part);
      mkdirSync(join(link, ".."), { recursive: true });
      if (name === "@schlessera") {
        const target = realpathSync(join(repo, "node_modules", name, part));
        symlinkSync(join(runtime, "packages", target.split("/").at(-1)!), link);
      } else symlinkSync(realpathSync(join(modules, name, part)), link);
    }
  }
  return runtime;
}
test("the lifecycle skill loads its jobs module from the pinned runtime without installing", async () => {
  const { dir, run, script, emit } = setup(845);
  const runtime = installation(dir);
  const output = join(dir, "product");
  script([
    `brain config check --json > '${output}' 2>&1; echo "exit $?" >> '${output}'`,
    `brain jobs pipeline --json >> '${output}' 2>&1; echo "exit $?" >> '${output}'`,
    `find "$HOME" > '${join(dir, "home")}'`,
    emit(overage),
  ]);
  // Mark the runtime's own copy to identify which one the product loads.
  const entry = join(runtime, "packages/module-jobs/src/module.ts");
  writeFileSync(
    entry,
    readFileSync(entry, "utf8") + '\nconsole.error("loaded " + import.meta.path);\n',
  );
  const row = await run({ EVAL_RUNTIME: runtime });
  expect(row.reason).toBe("Subscription limit or active overage");
  const text = readFileSync(output, "utf8");
  expect(text.match(/^exit \d+$/gm)).toEqual(["exit 0", "exit 0"]);
  expect(text).toContain("loaded " + realpathSync(entry));
  // Bun keeps transpiled sources under @t@. Any other cache entry is a downloaded package.
  expect(readFileSync(join(dir, "home"), "utf8")).not.toMatch(/install\/cache\/(?!@t@)\S/);
});
test("a runtime whose modules point elsewhere never starts a session", async () => {
  const { dir, ledger, run, stub } = setup(845);
  const runtime = installation(dir);
  const link = join(runtime, "node_modules/@schlessera/brain-common");
  rmSync(link);
  symlinkSync(join(repo, "packages/common"), link);
  stub(overage);
  const before = readFileSync(ledger, "utf8");
  const row = await run({ EVAL_RUNTIME: runtime });
  expect(row).toMatchObject({ status: "unavailable", reason: "Invalid external product runtime" });
  expect(readFileSync(ledger, "utf8")).toBe(before);
});

// These harnesses give the session file or shell tools with no limit of their own.
const openTools = [843, 844, 846, 847];
test("a session with open file tools needs a working namespace before any reservation", async () => {
  for (const issue of openTools)
    for (const broken of [true, false]) {
      const { dir, ledger, run, stub } = setup(issue);
      stub(overage);
      if (broken) writeFileSync(join(dir, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const before = readFileSync(ledger, "utf8");
      const row = await run();
      if (broken) {
        expect(row).toMatchObject({
          status: "unavailable",
          reason: "Filesystem isolation unavailable",
        });
        expect(readFileSync(ledger, "utf8")).toBe(before);
      } else {
        expect(row.reason).toBe("Subscription limit or active overage");
        expect(row.current?.calls).toHaveLength(1);
      }
    }
});

const bwrap = Bun.which("bwrap", { PATH: "/usr/local/bin:/usr/bin:/bin" });
const namespaces =
  !!bwrap &&
  Bun.spawnSync([bwrap, "--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "/bin/true"])
    .exitCode === 0;
// Runs wherever the host permits an unprivileged namespace. A live run without one refuses above.
test.skipIf(!namespaces)(
  "a measured session sees its own brain and the product, never evidence or other runs",
  async () => {
    for (const issue of openTools) {
      const { dir, run, script, emit } = setup(issue);
      rmSync(join(dir, "bwrap"));
      symlinkSync(bwrap!, join(dir, "bwrap"));
      const evidence = join(repo, "evals");
      script([
        "{",
        `for path in '${evidence}' '${join(repo, "experiments")}' '${join(repo, ".git")}' '${join(repo, "docs")}' '${join(dir, "usage.jsonl")}' "$PWD/../state.json" "$PWD/../intermediate.json" "$PWD/../../invocation.json" "$PWD/../invocation.json"; do test ! -e "$path" || echo "visible $path"; done`,
        `find '${dir}' '${repo}' -name 'results-*.json' -o -name cases.json -o -name goldens.json -o -name '*.receipt' | sed 's/^/found /'`,
        'echo "directory $(pwd -P)"',
        'echo "processes $(ls /proc | grep -c "^[0-9]")"',
        'touch "$HOME/kept" "$TMPDIR/kept" && echo writable-home',
        `touch '${join(repo, "packages/core/src/changed")}' 2>/dev/null && echo writable-product`,
        'brain --version > version.out 2>&1; echo "brain $?"',
        "} > probe.out 2>&1",
        emit(overage),
      ]);
      const row = await run();
      expect(row.reason).toBe("Subscription limit or active overage");
      const found = Array.from(new Bun.Glob("**/probe.out").scanSync({ cwd: dir, dot: true }));
      expect(found).toHaveLength(1);
      const text = readFileSync(join(dir, found[0]), "utf8");
      expect(text).not.toMatch(/^(visible|found|writable-product)/m);
      expect(text).toMatch(/^directory .*\/brain$/m);
      expect(text).toContain("writable-home");
      expect(text).toContain("brain 0");
      expect(Number(/processes (\d+)/.exec(text)![1])).toBeLessThan(10);
      expect(Array.from(new Bun.Glob("**/kept").scanSync({ cwd: dir, dot: true }))).toEqual([]);
    }
  },
);

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_NATIVE_HOST_CELLS,
  DEFAULT_NATIVE_HOST_CONCURRENCY,
  DEFAULT_NATIVE_HOST_LOOP_MINOR,
  nativeHostDockerArgs,
  parseNativeHostConcurrency,
  planNativeHostCells,
} from "../prove-native-host";
import {
  COMPANION_IDENTITY_LOOP_MINOR,
  DEFAULT_IDENTITY_LOOP_MINOR,
  compileIdentityHelpers,
  identityNativeFixture,
  validateFaultScriptsBatch,
  workerIdentityDockerArgs,
} from "../prove-worker-identity";
import {
  REFERENCE_POOL_SHARDS,
  mergeReferencePoolReceipts,
  referencePoolDockerArgs,
} from "../prove-reference-pool";

const ROOT = join(import.meta.dir, "../..");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("native host matrix sharding", () => {
  test("assigns five distinct loop minors ordered longest-first with expected-failure on 1790", () => {
    const cells = planNativeHostCells({ selectedLength: 0, retainIndexNamespace: false });
    expect(cells).toEqual([...DEFAULT_NATIVE_HOST_CELLS]);
    expect(cells).toHaveLength(5);
    expect(cells[0]).toMatchObject({
      kind: "expected-failure",
      backend: "pi",
      uid: "0",
      retainIndexNamespace: true,
      loopMinor: DEFAULT_NATIVE_HOST_LOOP_MINOR,
    });
    const minors = cells.map((cell) => cell.loopMinor);
    expect(new Set(minors).size).toBe(5);
    expect(minors).toEqual([1790, 1791, 1792, 1793, 1794]);
    const healthyPairs = cells
      .filter((cell) => cell.kind === "healthy")
      .map((cell) => `${cell.backend}:${cell.uid}`)
      .sort();
    expect(healthyPairs).toEqual(["claude:0", "claude:1000", "pi:0", "pi:1000"]);
  });

  test("validates concurrency overrides and emits per-cell device-cgroup rules and env", () => {
    expect(parseNativeHostConcurrency(undefined)).toBe(DEFAULT_NATIVE_HOST_CONCURRENCY);
    expect(parseNativeHostConcurrency("2")).toBe(2);
    expect(parseNativeHostConcurrency("5")).toBe(5);
    expect(() => parseNativeHostConcurrency("0")).toThrow(/Invalid BRAIN_NATIVE_HOST_CONCURRENCY/);
    expect(() => parseNativeHostConcurrency("6")).toThrow(/between 1 and 5/);

    const defaultArgs = nativeHostDockerArgs(
      "/repo",
      "/repo/tmp/native-host-proof/run-a",
      "0",
      "pi",
      true,
      false,
      "/usr/local/bin/bun",
    );
    expect(defaultArgs).toContain("--device-cgroup-rule=b 7:1790 rwm");
    expect(defaultArgs).toContain("--env=BRAIN_WORKSPACE_ACCESS=read");
    expect(defaultArgs.some((arg) => arg.startsWith("--env=BRAIN_NATIVE_PROOF_LOOP_MINOR="))).toBe(
      false,
    );

    const shardedArgs = nativeHostDockerArgs(
      "/repo",
      "/repo/tmp/native-host-proof/run-b",
      "1000",
      "claude",
      true,
      false,
      "/usr/local/bin/bun",
      false,
      false,
      undefined,
      {},
      1792,
      "brain-kit-native-host-test",
    );
    expect(shardedArgs).toContain("--name");
    expect(shardedArgs).toContain("brain-kit-native-host-test");
    expect(shardedArgs).toContain("--env=BRAIN_NATIVE_PROOF_LOOP_MINOR=1792");
    expect(shardedArgs).toContain("--device-cgroup-rule=b 7:1792 rwm");
    expect(shardedArgs).not.toContain("--device-cgroup-rule=b 7:1790 rwm");
    expect(() =>
      nativeHostDockerArgs(
        "/repo",
        "/repo/tmp/native-host-proof/run-c",
        "0",
        "pi",
        true,
        false,
        "/usr/local/bin/bun",
        false,
        false,
        undefined,
        {},
        1789,
      ),
    ).toThrow(/Invalid native host loop minor/);
  });

  test("owned-remove and loop-evidence Python helpers honor non-default loop minors and refuse invalid values", () => {
    const result = Bun.spawnSync(
      [
        "python3",
        "-I",
        "-B",
        "-c",
        [
          "import importlib.util, json, pathlib",
          `base = pathlib.Path(${JSON.stringify(join(ROOT, "scripts/native-proof"))})`,
          "def load(name, file):",
          "    spec = importlib.util.spec_from_file_location(name, base / file)",
          "    mod = importlib.util.module_from_spec(spec)",
          "    spec.loader.exec_module(mod)",
          "    return mod",
          "owned = load('owned_remove', 'owned-remove.py')",
          "evidence = load('loop_evidence', 'loop-evidence.py')",
          "print(json.dumps({'owned': owned.active_minor(), 'sysfs': str(owned.sysfs_link_for(owned.active_minor())), 'evidence': evidence.active_minor()}))",
        ].join("\n"),
      ],
      {
        env: { ...process.env, BRAIN_NATIVE_PROOF_LOOP_MINOR: "1793" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      owned: 1793,
      sysfs: "/sys/dev/block/7:1793",
      evidence: 1793,
    });

    for (const [file, pattern] of [
      ["owned-remove.py", "Owned remove loop minor out of allowed range"],
      ["loop-evidence.py", "Loop evidence minor out of allowed range"],
    ] as const) {
      const invalid = Bun.spawnSync(
        [
          "python3",
          "-I",
          "-B",
          "-c",
          [
            "import importlib.util, pathlib",
            `spec = importlib.util.spec_from_file_location('mod', pathlib.Path(${JSON.stringify(join(ROOT, "scripts/native-proof", file))}))`,
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "mod.active_minor()",
          ].join("\n"),
        ],
        {
          env: { ...process.env, BRAIN_NATIVE_PROOF_LOOP_MINOR: "7" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(invalid.exitCode).not.toBe(0);
      expect(invalid.stderr.toString()).toContain(pattern);
    }
  });
});

describe("worker identity parallel build and sharded container helpers", () => {
  test("compiles C helper fixtures concurrently and propagates failures with per-task logs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-identity-cc-"));
    temps.push(dir);
    const okTasks = [0, 1, 2].map((index) => {
      const source = join(dir, `helper-${index}.c`);
      writeFileSync(source, `int main(void) { return ${index}; }\n`);
      return {
        label: `helper-${index}`,
        source,
        output: join(dir, `helper-${index}`),
        log: join(dir, `helper-${index}.log`),
      };
    });
    await compileIdentityHelpers(okTasks, 2);
    for (const [index, task] of okTasks.entries()) {
      const run = Bun.spawnSync([task.output], { stdout: "ignore", stderr: "ignore" });
      expect(run.exitCode).toBe(index);
      expect(readFileSync(task.log, "utf8")).toBe("");
    }

    const brokenSource = join(dir, "broken.c");
    const brokenLog = join(dir, "broken.log");
    writeFileSync(brokenSource, "int main(void) { return undeclared_symbol; }\n");
    await expect(
      compileIdentityHelpers(
        [
          {
            label: "broken-helper",
            source: brokenSource,
            output: join(dir, "broken"),
            log: brokenLog,
          },
        ],
        2,
      ),
    ).rejects.toThrow(/broken-helper compilation failed/);
    expect(readFileSync(brokenLog, "utf8")).toContain("undeclared_symbol");
  });

  test("validates Python fault scripts in one batch via stdin (ignoring large extra fields) and names the offending script on syntax error", () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-identity-ast-"));
    temps.push(dir);
    const first = join(dir, "good.py");
    const second = join(dir, "bad.py");
    writeFileSync(first, "x = 1 + 2\n");
    writeFileSync(second, "def broken(:\n");
    // Mirrors the live caller passing `{ name, path, script, binary }` whose combined
    // script bodies exceed Linux MAX_ARG_STRLEN (128 KiB) if serialized into argv.
    const oversizedCallerEntries = Array.from({ length: 12 }, (_, index) => ({
      name: `good-${index}`,
      path: first,
      script: "x = 1\n".repeat(4000),
      binary: join(dir, `bin-${index}`),
    }));
    expect(() => validateFaultScriptsBatch(oversizedCallerEntries)).not.toThrow();
    expect(() =>
      validateFaultScriptsBatch([
        { name: "good", path: first },
        { name: "bad-fault", path: second },
      ]),
    ).toThrow(/Invalid fault fixture bad-fault/);
  });

  test("splits identity native fixture into disjoint core and prepared-consumer phases with distinct minors", () => {
    const raw = readFileSync(join(ROOT, "scripts/native-proof/fixture.py"), "utf8");
    const baseOptions = {
      applicationTimeoutMs: 180_000,
      sharedGit: false,
      privateGitInputs: false,
      applicationQualification: false,
      probeStatePlacement: false,
      bootPruneCapture: false,
      omitProbeStatePlacement: false,
    };
    const core = identityNativeFixture(raw, { ...baseOptions, phases: "core" });
    const companion = identityNativeFixture(raw, { ...baseOptions, phases: "prepared-consumer" });
    expect(core).toContain("identity-manager.native.ts");
    expect(core).toContain("ordinary-identity-root.ts");
    expect(core).not.toContain("prepared-consumer-native-root.ts");

    expect(companion).toContain("prepared-consumer-native-root.ts");
    expect(companion).toContain("--cleanup-failure");
    expect(companion).not.toContain("identity-manager.native.ts");
    expect(companion).not.toContain("ordinary-identity-root.ts");

    for (const [label, source] of [
      ["core", core],
      ["companion", companion],
    ] as const) {
      const parsed = Bun.spawnSync(
        ["python3", "-I", "-S", "-c", "import ast, sys; ast.parse(sys.stdin.read())"],
        { stdin: Buffer.from(source), stdout: "pipe", stderr: "pipe" },
      );
      expect(parsed.exitCode, `${label}: ${parsed.stderr.toString()}`).toBe(0);
    }

    const variants = { db: false, boot: false, prune: false, inventory: false, scratch: false };
    const companionArgs = workerIdentityDockerArgs(
      "/repo",
      "/repo/tmp/worker-identity-proof/run-companion-a",
      "brain-kit-identity-companion",
      "brain-kit-native-runtime:1",
      true,
      variants,
      "/usr/local/bin/bun",
      COMPANION_IDENTITY_LOOP_MINOR,
    );
    expect(COMPANION_IDENTITY_LOOP_MINOR).not.toBe(DEFAULT_IDENTITY_LOOP_MINOR);
    expect(companionArgs).toContain(
      `--env=BRAIN_NATIVE_PROOF_LOOP_MINOR=${COMPANION_IDENTITY_LOOP_MINOR}`,
    );
    expect(companionArgs).toContain(
      `--device-cgroup-rule=b 7:${COMPANION_IDENTITY_LOOP_MINOR} rwm`,
    );
    expect(() =>
      workerIdentityDockerArgs(
        "/repo",
        "/repo/tmp/worker-identity-proof/run-bad",
        "brain-kit-identity-bad",
        "brain-kit-native-runtime:1",
        true,
        variants,
        "/usr/local/bin/bun",
        1700,
      ),
    ).toThrow(/Invalid worker identity loop minor/);
  });
});

describe("reference pool sharding and receipt merging", () => {
  test("assigns four disjoint loop minors across core and extended shards", () => {
    const minors = REFERENCE_POOL_SHARDS.flatMap((entry) => [...entry.loopMinors]);
    expect(minors).toEqual([2428, 2429, 2430, 2431]);
    expect(new Set(minors).size).toBe(4);

    const extendedArgs = referencePoolDockerArgs(
      "/repo",
      "/repo/tmp/reference-pool-proof/run-pool-extended-a",
      true,
      "/usr/local/bin/bun",
      undefined,
      "abc123",
      { loopMinors: [2430, 2431], shard: "extended", containerName: "brain-kit-refpool-extended" },
    );
    expect(extendedArgs).toContain("--name");
    expect(extendedArgs).toContain("brain-kit-refpool-extended");
    expect(extendedArgs).toContain("--env=BRAIN_REFERENCE_POOL_STORE_MINOR=2430");
    expect(extendedArgs).toContain("--env=BRAIN_REFERENCE_POOL_POOL_MINOR=2431");
    expect(extendedArgs).toContain("--env=BRAIN_REFERENCE_POOL_SHARD=extended");
    expect(extendedArgs).toContain("--device-cgroup-rule=b 7:2430 rwm");
    expect(extendedArgs).toContain("--device-cgroup-rule=b 7:2431 rwm");
    expect(extendedArgs).not.toContain("--device-cgroup-rule=b 7:2428 rwm");

    expect(() =>
      referencePoolDockerArgs(
        "/repo",
        "/repo/tmp/reference-pool-proof/run-bad",
        true,
        "/usr/local/bin/bun",
        undefined,
        undefined,
        { loopMinors: [2430, 2430] },
      ),
    ).toThrow(/Invalid reference pool loop minors/);
  });

  test("merged pool observations identify their shard even when only core remeasures", () => {
    const receipts = (attempts: number) => [
      { kind: "qualified" },
      { kind: "baseline" },
      ...Array.from({ length: attempts }, (_, i) => ({
        kind: "final-observation",
        attempt: i + 1,
      })),
      { kind: "final", attempts },
      { kind: "passed" },
    ];
    const merged = mergeReferencePoolReceipts(receipts(2), receipts(1));
    expect(merged, "REFERENCE_POOL_SHARD_EVIDENCE").toEqual([
      { kind: "qualified", shard: "core" },
      { kind: "baseline", shard: "core" },
      { kind: "final-observation", attempt: 1, shard: "core" },
      { kind: "final-observation", attempt: 2, shard: "core" },
      { kind: "baseline", shard: "extended" },
      { kind: "final-observation", attempt: 1, shard: "extended" },
      { kind: "final", attempts: 2, shard: "core" },
      { kind: "passed", shard: "core" },
    ]);
  });

  test("merges shard receipts preserving every section receipt without duplicating bookends and fails closed when a shard omits them", () => {
    const merged = mergeReferencePoolReceipts(
      [
        { kind: "qualified", shard: "core" },
        { kind: "bound", name: "COMPRESSED" },
        { kind: "cli", code: 0 },
        { kind: "final", final: 0 },
        { kind: "passed" },
      ],
      [
        { kind: "qualified", shard: "extended" },
        { kind: "acquisition", ok: true },
        { kind: "growth-clean", flags: [] },
        { kind: "final", final: 0 },
        { kind: "passed" },
      ],
    );
    expect(merged.map((row) => row.kind)).toEqual([
      "qualified",
      "bound",
      "cli",
      "acquisition",
      "growth-clean",
      "final",
      "passed",
    ]);

    expect(() =>
      mergeReferencePoolReceipts(
        [{ kind: "qualified" }, { kind: "passed" }],
        [{ kind: "qualified" }, { kind: "final" }, { kind: "passed" }],
      ),
    ).toThrow(/core shard omitted its final reclamation receipt/);

    expect(() =>
      mergeReferencePoolReceipts(
        [{ kind: "qualified" }, { kind: "final" }, { kind: "passed" }],
        [{ kind: "qualified" }, { kind: "final" }],
      ),
    ).toThrow(/extended shard omitted its passed receipt/);
  });
});

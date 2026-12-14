// The pack job's table and assertions (scripts/ci-pack.ts), without packing.
// Packing, installing and probing for real is the job itself: CI runs it, and
// `bun run check:pack` runs it locally.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BIN_PROBE_NAMES,
  BIN_PROBES,
  combinedSpecs,
  CONSUMER_CHECKS,
  lockProblems,
  missingEntries,
  OWN_PROCESS,
  PACK_TABLE,
  packPlan,
  PROBES,
  react18Children,
  run,
  type PackRow,
} from "../ci-pack";
import { assertTarballPublishPins, checkTarballPins } from "../checks/check-publish-pins";
import { watchdogMs } from "../test-deadlines";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A workspace of Ithaca packages: `palace` depends on `loom`. */
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "ci-pack-"));
  roots.push(root);
  for (const [dir, manifest] of Object.entries({
    loom: { name: "@schlessera/brain-loom", version: "1.0.0" },
    palace: {
      name: "@schlessera/brain-palace",
      version: "1.0.0",
      dependencies: { "@schlessera/brain-loom": "workspace:*" },
    },
    suitors: { name: "@schlessera/brain-suitors", version: "1.0.0", private: true },
  })) {
    mkdirSync(join(root, "packages", dir), { recursive: true });
    writeFileSync(join(root, "packages", dir, "package.json"), JSON.stringify(manifest));
  }
  return root;
}

const valid: Record<string, PackRow> = {
  palace: { files: ["dist/index.js"], bun: ["@schlessera/brain-palace"], node: "bun-only" },
  loom: {
    files: ["dist/shroud.js"],
    bun: ["@schlessera/brain-loom/shroud"],
    node: ["@schlessera/brain-loom/shroud"],
  },
};

describe("pack plan", () => {
  test("pairs each publishable package with its row, in publish order", () => {
    expect(packPlan(workspace(), valid).map((e) => [e.pkg.dir, e.row])).toEqual([
      ["loom", valid.loom],
      ["palace", valid.palace],
    ]);
  });

  test("refuses a package with no row and a row with no package, naming both", () => {
    const table = { loom: valid.loom!, suitors: valid.palace! };
    expect(() => packPlan(workspace(), table)).toThrow(
      /packages\/palace has no row[\s\S]*row suitors names no publishable package/,
    );
  });

  test("refuses rows that cannot hold", () => {
    const root = workspace();
    const refuses = (row: PackRow, message: string) =>
      expect(() => packPlan(root, { ...valid, palace: row })).toThrow(message);
    refuses(
      { ...valid.palace!, bun: ["@schlessera/brain-loom"] },
      "palace: @schlessera/brain-loom is not a @schlessera/brain-palace specifier",
    );
    refuses(
      { ...valid.palace!, node: ["@schlessera/brain-palace-annex"] },
      "palace: @schlessera/brain-palace-annex is not a @schlessera/brain-palace specifier",
    );
    refuses({ ...valid.palace!, bun: [] }, "palace: no Bun import");
    refuses({ ...valid.palace!, node: [] }, "palace: no Node import and not bun-only");
    refuses(
      { ...valid.palace!, files: [] },
      "palace: its root is imported but dist/index.js is not a required tarball entry",
    );
    refuses(
      { files: [], bun: ["@schlessera/brain-palace/hall"], node: "bun-only" },
      "dist/index.js is not a required tarball entry",
    );
  });
});

describe("tarball entries", () => {
  const listing = [
    "package/package.json",
    "package/dist/index.js",
    "package/dist/hooks/",
    "package/skills/loom/SKILL.md",
  ];
  test("a file must be listed exactly", () => {
    expect(missingEntries(listing, ["dist/index.js", "skills/loom/SKILL.md"])).toEqual([]);
    expect(missingEntries(listing, ["dist/index", "dist/index.js.map"])).toEqual([
      "dist/index",
      "dist/index.js.map",
    ]);
  });
  test("a directory needs an entry under it, not just itself", () => {
    expect(missingEntries(listing, ["skills/"])).toEqual([]);
    expect(missingEntries(listing, ["dist/hooks/"])).toEqual(["dist/hooks/"]);
  });
});

describe("React 18 lockfile", () => {
  const entries = packPlan(workspace(), valid);
  const packed = `"@schlessera/brain-loom": ["@schlessera/brain-loom@../brainkit-tarballs/loom.tgz", {}],
    "@schlessera/brain-palace": ["@schlessera/brain-palace@../brainkit-tarballs/palace.tgz", {}],`;
  test("every internal package resolves to its tarball", () => {
    expect(lockProblems(packed, entries)).toEqual([]);
  });
  test("a registry copy, nested or not, fails", () => {
    const nested = `${packed}\n    "@schlessera/brain-palace/@schlessera/brain-loom": ["@schlessera/brain-loom@1.0.0", "", {}],`;
    expect(lockProblems(nested, entries)).toEqual([
      "@schlessera/brain-loom resolved from 1.0.0, not a packed tarball",
    ]);
    expect(
      lockProblems(packed.replace("../brainkit-tarballs/palace.tgz", "1.0.0"), entries),
    ).toEqual([
      "@schlessera/brain-palace resolved from 1.0.0, not a packed tarball",
      "@schlessera/brain-palace did not resolve to palace.tgz",
    ]);
  });
});

describe("named probes", () => {
  const rows = Object.values(PACK_TABLE);
  test("every probe and bin probe runs for some package", () => {
    // A probe dropped from its row would otherwise stop running with no failure.
    const used = new Set(
      rows.flatMap((row) => [...(row.bunProbes ?? []), ...(row.nodeProbes ?? [])]),
    );
    expect(PROBES.filter((name) => !used.has(name))).toEqual([]);
    const bins = new Set(rows.flatMap((row) => row.bins ?? []));
    expect(BIN_PROBE_NAMES.filter((name) => !bins.has(name))).toEqual([]);
  });

  test("the names match the implementations", () => {
    const source = readFileSync(join(import.meta.dir, "../ci-pack-probe.mjs"), "utf8");
    const block = /const PROBES = \{([\s\S]*?)\};/.exec(source)?.[1] ?? "";
    expect([...block.matchAll(/"([a-z0-9-]+)":/g)].map((m) => m[1]).sort()).toEqual(
      [...PROBES].sort(),
    );
    expect(Object.keys(BIN_PROBES).sort()).toEqual([...BIN_PROBE_NAMES].sort());
  });

  test("own-process probes are Bun probes", () => {
    for (const row of rows)
      for (const name of row.nodeProbes ?? []) expect(OWN_PROCESS).not.toContain(name);
  });
});

describe("combined passes", () => {
  test("load every publishable package in one Bun and one Node process", () => {
    const entries = packPlan(join(import.meta.dir, "../.."));
    const { bun, node } = combinedSpecs(entries);
    const owner = (specifier: string) =>
      entries.find(({ pkg }) => specifier === pkg.name || specifier.startsWith(`${pkg.name}/`))?.pkg
        .dir;
    const all = entries.map(({ pkg }) => pkg.dir).sort();
    expect([...new Set(bun.imports!.map(owner))].sort()).toEqual(all);
    expect([...new Set([...node.imports!, ...node.bunOnly!].map(owner))].sort()).toEqual(all);
    expect(bun.probes).not.toContain("travel-cli");
    expect(bun.probes!.length + node.probes!.length).toBeGreaterThan(0);
  });
});

describe("packed probe children start without provider credentials (#4771)", () => {
  // Fictional values; the names are ones the canonical rule removes and the old hand lists kept.
  const CREDENTIALS = {
    OPENAI_API_KEY: "odysseus-fictional-openai",
    AWS_SECRET_ACCESS_KEY: "odysseus-fictional-aws",
    CLAUDE_CODE_OAUTH_TOKEN: "odysseus-fictional-oauth",
  };
  const dump = `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.PROBE_ENV_DUMP, JSON.stringify(Object.keys(process.env)));\n`;
  const fixture = () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-pack-env-"));
    roots.push(dir);
    return dir;
  };

  test("ci-pack's run hands its child none of them", async () => {
    const dir = fixture(),
      out = join(dir, "env.json"),
      script = join(dir, "dump.ts");
    writeFileSync(script, dump);
    const saved = Object.fromEntries(
      Object.keys(CREDENTIALS).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, CREDENTIALS, { PROBE_ENV_DUMP: out });
    try {
      await run("environment probe", [process.execPath, script], dir);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      delete process.env.PROBE_ENV_DUMP;
    }
    const seen: string[] = JSON.parse(readFileSync(out, "utf8"));
    expect(seen).toContain("PROBE_ENV_DUMP");
    expect(seen.filter((key) => key in CREDENTIALS)).toEqual([]);
  });

  // Each probe script runs against a fake consumer whose first child records its environment and fails.
  const PROBE_SCRIPTS: Record<string, (consumer: string) => void> = {
    "check-module-query-package.ts": (consumer) => fakeBrain(consumer),
    "check-pi-query-package.ts": (consumer) => fakeBrain(consumer),
    "check-ui-server-query-package.ts": (consumer) => {
      mkdirSync(join(consumer, "node_modules/@schlessera/brain"), { recursive: true });
      const server = join(consumer, "node_modules/@schlessera/brain-ui-server");
      mkdirSync(server, { recursive: true });
      writeFileSync(
        join(server, "package.json"),
        JSON.stringify({
          name: "@schlessera/brain-ui-server",
          type: "module",
          exports: { ".": "./index.js" },
        }),
      );
      writeFileSync(join(server, "index.js"), `${dump}process.exit(1);\n`);
    },
  };
  function fakeBrain(consumer: string) {
    mkdirSync(join(consumer, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(consumer, "node_modules/.bin/brain"), `${dump}process.exit(1);\n`);
  }

  for (const [script, prepare] of Object.entries(PROBE_SCRIPTS)) {
    test(`${script} hands its child none of them and no BRAIN_RERANK_MODE`, () => {
      const consumer = fixture(),
        out = join(fixture(), "env.json");
      prepare(consumer);
      const probe = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../checks", script), "--root", consumer],
        {
          env: { ...process.env, ...CREDENTIALS, BRAIN_RERANK_MODE: "off", PROBE_ENV_DUMP: out },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(probe.exitCode, "the fake consumer fails the probe after its first child").not.toBe(0);
      const seen: string[] = JSON.parse(readFileSync(out, "utf8"));
      expect(seen).toContain("BRAIN_ROOT");
      expect(seen.filter((key) => key in CREDENTIALS || key === "BRAIN_RERANK_MODE")).toEqual([]);
    });
  }
});

describe("check-ui-server-query-package.ts settles its concurrent probes (#5829)", () => {
  // Fixture scheduling, not a timeout claim: after the failing probe exits, the
  // other one holds this long, so a script that stops waiting at the first
  // failure has long exited before it finishes.
  const HOLD_AFTER_FAILURE_MS = 300;

  test("a probe that fails first is reported only after its sibling has finished", async () => {
    const consumer = mkdtempSync(join(tmpdir(), "ci-pack-settle-"));
    const marks = mkdtempSync(join(tmpdir(), "ci-pack-settle-marks-"));
    roots.push(consumer, marks);
    const storagePid = join(marks, "storage.pid"),
      finished = join(marks, "policy-finished");
    mkdirSync(join(consumer, "node_modules/@schlessera/brain"), { recursive: true });
    const server = join(consumer, "node_modules/@schlessera/brain-ui-server");
    mkdirSync(join(server, "src/db"), { recursive: true });
    writeFileSync(
      join(server, "package.json"),
      JSON.stringify({
        name: "@schlessera/brain-ui-server",
        type: "module",
        exports: { ".": "./index.js" },
      }),
    );
    // The `absent` Storage probe's first import: it records its pid and fails at once.
    writeFileSync(
      join(server, "src/db/client.ts"),
      `import { renameSync, writeFileSync } from "node:fs";\n` +
        `writeFileSync(${JSON.stringify(`${storagePid}.tmp`)}, String(process.pid));\n` +
        `renameSync(${JSON.stringify(`${storagePid}.tmp`)}, ${JSON.stringify(storagePid)});\n` +
        `throw new Error("STORAGE_PROBE_FAILS_FIRST");\n`,
    );
    // The policy probe's package import: it finishes only after the Storage probe
    // has exited and the hold has passed. The bound ends it if that never happens.
    writeFileSync(
      join(server, "index.js"),
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";\n` +
        `const hold = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);\n` +
        `const gone = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } };\n` +
        `const bound = Date.now() + ${watchdogMs(10_000)};\n` +
        `let seen = "bound";\n` +
        `while (Date.now() < bound) {\n` +
        `  const pid = existsSync(${JSON.stringify(storagePid)}) ? Number(readFileSync(${JSON.stringify(storagePid)}, "utf8")) : 0;\n` +
        `  if (pid > 0 && gone(pid)) { seen = "after the Storage probe exited"; break; }\n` +
        `  hold(5);\n` +
        `}\n` +
        `hold(${HOLD_AFTER_FAILURE_MS});\n` +
        `writeFileSync(${JSON.stringify(finished)}, seen);\n` +
        `process.exit(1);\n`,
    );
    const probe = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../checks/check-ui-server-query-package.ts"),
        "--root",
        consumer,
      ],
      { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    const [, stderr, code] = await Promise.all([
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
    expect(code, stderr).not.toBe(0);
    expect(existsSync(finished), "PROBE_SCRIPT_WAITS_FOR_EVERY_PROBE").toBe(true);
    expect(readFileSync(finished, "utf8"), "STORAGE_PROBE_FAILED_FIRST").toBe(
      "after the Storage probe exited",
    );
  });
});

describe("ci-pack's React 18 children settle together (#5852)", () => {
  // Fixture scheduling, not a timeout claim: after the typecheck fails, each
  // probe holds this long, so a task that stops waiting at the first failure has
  // long settled before either probe finishes.
  const HOLD_AFTER_FAILURE_MS = 300;

  test("a typecheck that fails first is reported only after both probes have finished", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-pack-react18-root-"));
    const consumer = mkdtempSync(join(tmpdir(), "ci-pack-react18-"));
    const marks = mkdtempSync(join(tmpdir(), "ci-pack-react18-marks-"));
    roots.push(root, consumer, marks);
    const typecheckPid = join(marks, "typecheck.pid");
    // The React 18 typecheck: it records its pid and fails at once.
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    writeFileSync(
      join(root, "node_modules/.bin/tsrs"),
      `#!/bin/sh\n` +
        `echo $$ > ${JSON.stringify(`${typecheckPid}.tmp`)}\n` +
        `mv ${JSON.stringify(`${typecheckPid}.tmp`)} ${JSON.stringify(typecheckPid)}\n` +
        `test "$*" = "-p tsconfig.json --pretty false --fast false" || exit 9\n` +
        `echo REACT18_TYPECHECK_FAILS_FIRST >&2\n` +
        `exit 2\n`,
      { mode: 0o755 },
    );
    // Both probes, under Bun and under Node: each finishes only after the typecheck
    // has exited and the hold has passed. The bound ends it if that never happens.
    writeFileSync(
      join(consumer, ".brainkit-pack-probe.mjs"),
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";\n` +
        `const runtime = process.versions.bun ? "bun" : "node";\n` +
        `const hold = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);\n` +
        `const gone = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } };\n` +
        `const bound = Date.now() + ${watchdogMs(10_000)};\n` +
        `let seen = "bound";\n` +
        `while (Date.now() < bound) {\n` +
        `  const pid = existsSync(${JSON.stringify(typecheckPid)}) ? Number(readFileSync(${JSON.stringify(typecheckPid)}, "utf8")) : 0;\n` +
        `  if (pid > 0 && gone(pid)) { seen = "after the typecheck exited"; break; }\n` +
        `  hold(5);\n` +
        `}\n` +
        `hold(${HOLD_AFTER_FAILURE_MS});\n` +
        `writeFileSync(${JSON.stringify(marks)} + "/" + runtime + "-probe", seen);\n`,
    );
    let failure: unknown;
    try {
      await react18Children(root, consumer, { label: "React 18 settle" });
    } catch (error) {
      failure = error;
    }
    const finished = (runtime: string) =>
      existsSync(join(marks, `${runtime}-probe`))
        ? readFileSync(join(marks, `${runtime}-probe`), "utf8")
        : "still running";
    const atSettle = { bun: finished("bun"), node: finished("node") };
    expect(String(failure), "REACT18_TYPECHECK_FAILURE_REPORTED").toContain(
      "REACT18_TYPECHECK_FAILS_FIRST",
    );
    expect(atSettle, "REACT18_CHILDREN_SETTLE_TOGETHER").toEqual({
      bun: "after the typecheck exited",
      node: "after the typecheck exited",
    });
  });
});

describe("tarball publish-pin verification", () => {
  function writeTarball(dir: string, name: string, manifest: object): void {
    const stage = mkdtempSync(join(tmpdir(), "ci-pack-tar-stage-"));
    roots.push(stage);
    mkdirSync(join(stage, "package"), { recursive: true });
    writeFileSync(join(stage, "package", "package.json"), JSON.stringify(manifest));
    const packed = Bun.spawnSync(["tar", "-czf", join(dir, `${name}.tgz`), "-C", stage, "package"]);
    expect(packed.exitCode).toBe(0);
  }

  test("accepts matching workspace pins and refuses stale or missing tarballs", async () => {
    const root = workspace();
    const tarballs = mkdtempSync(join(tmpdir(), "ci-pack-tarballs-"));
    roots.push(tarballs);

    writeTarball(tarballs, "palace", {
      name: "@schlessera/brain-palace",
      version: "1.0.0",
      dependencies: { "@schlessera/brain-loom": "1.0.0" },
    });
    expect(await checkTarballPins(root, tarballs)).toEqual([]);
    await expect(assertTarballPublishPins(root, tarballs)).resolves.toBeUndefined();

    writeTarball(tarballs, "palace", {
      name: "@schlessera/brain-palace",
      version: "1.0.0",
      dependencies: { "@schlessera/brain-loom": "0.9.0" },
    });
    expect(await checkTarballPins(root, tarballs)).toEqual([
      {
        package: "@schlessera/brain-palace",
        dep: "@schlessera/brain-loom",
        pinned: "0.9.0",
        expected: "1.0.0",
      },
    ]);
    await expect(assertTarballPublishPins(root, tarballs)).rejects.toThrow(
      /Publish refused: @schlessera\/brain-palace would ship @schlessera\/brain-loom@0\.9\.0, but the workspace version is 1\.0\.0[\s\S]*rm bun\.lock && bun install/,
    );

    const emptyTarballs = mkdtempSync(join(tmpdir(), "ci-pack-tarballs-empty-"));
    roots.push(emptyTarballs);
    await expect(checkTarballPins(root, emptyTarballs)).rejects.toThrow(
      /could not read package\/package\.json/,
    );
  });
});

describe("consumer check concurrency safety", () => {
  test("marks checks that rename node_modules entries as mutatesInstall", () => {
    const uiServerCheck = CONSUMER_CHECKS.find(
      (check) => check.script === "checks/check-ui-server-query-package.ts",
    );
    expect(uiServerCheck?.mutatesInstall).toBe(true);
  });
});

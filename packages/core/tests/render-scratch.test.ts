/**
 * `brain render` and the scratch area (#310): transient output lands inside
 * the brain, where the UI can open it, and only once git ignores it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { basename, join } from "path";

import { ignoreScratch, SCRATCH_MAX_BYTES } from "../src/lib/scratch";
import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { hygieneCliClock } from "./hygiene-clock";
import { git, gitResult } from "./git-fixture";

let root: string;

// A watchdog, not proof: it only stops a hang. Kept at 120 s after #3862: the
// whole file's slowest of five local runs took 2.1 s, and a lower cap buys no speed.
const CLI_TIMEOUT_MS = 120_000;

beforeEach(() => {
  // A git repository with no ignore line for scratch: an existing brain from
  // before the scratch area existed.
  root = makeTempBrain({ empty: true });
  writeFileSync(join(root, "brain.config.json"), "{}");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes/trip.md"), "# Trip\n");
  git(root, "init", "-q");
  writeFileSync(join(root, ".gitignore"), "node_modules\n");
});

afterEach(() => cleanup(root));

// The ignore line `brain doctor --fix` writes, written in-process: the doctor's
// own fix is proved by the tests that name it, and a CLI launch costs most of a second.
const ignored = () => expect(ignoreScratch(root)).toBe(true);

const scratchFiles = () =>
  existsSync(join(root, ".brain/scratch")) ? readdirSync(join(root, ".brain/scratch")) : [];

// Exercise ordinary variants through the real CLI entry point. Keep child
// processes for stdin, exits, the fixed clock and cross-command workflows.
function render(input: string, ...args: string[]) {
  return runCliInProcess(root, ["render", input, "--format", "html", ...args, "--json"]);
}

function renderedHtml(stdout: string, input: string, title: string | null, heading: string) {
  const report = JSON.parse(stdout);
  expect(report).toMatchObject({
    input,
    format: "html",
    pages: null,
    title,
    allowHosts: [],
    warnings: [],
  });
  const html = readFileSync(join(root, report.output), "utf8");
  expect(html).toContain(`<h1>${heading}</h1>`);
  expect(report.bytes).toBe(Buffer.byteLength(html));
  return report.output as string;
}

async function doctor(fix = false) {
  const result = await runCli(root, ["doctor", ...(fix ? ["--fix"] : []), "--json"]);
  expect(result.code, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout) as {
    checks: { id: string; status: string }[];
    fixesApplied?: string[];
  };
  expect(report.checks.filter((c) => c.id === "scratch").map((c) => c.status)).toEqual([
    fix ? "pass" : "warn",
  ]);
  return report.fixesApplied;
}

describe("render into the scratch area", () => {
  test("refuses while scratch is not gitignored, and names the fix", async () => {
    const res = await runCli(root, ["render", "notes/trip.md", "--format", "html", "--scratch"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("brain doctor --fix");
    expect(res.stdout).toBe("");
    expect(scratchFiles()).toEqual([]);
  });

  test(
    "brain doctor --fix makes it writable, and the render lands there, uncommittable",
    async () => {
      expect(await doctor(true)).toContain("scratch");
      const ignore = readFileSync(join(root, ".gitignore"), "utf8");
      expect(ignore).toStartWith("node_modules\n");
      expect(ignore).toContain(".brain/scratch/");
      const res = await runCli(root, [
        "render",
        "notes/trip.md",
        "--format",
        "html",
        "--scratch",
        "--json",
      ]);
      expect(res.code).toBe(0);
      const output = renderedHtml(res.stdout, "notes/trip.md", "notes/trip.md", "Trip");
      expect(output).toMatch(/^\.brain\/scratch\/trip-\d{8}T\d{9}Z-[0-9a-f]{6}\.html$/);
      // Nothing in scratch is something git would commit.
      git(root, "add", "-A");
      const staged = git(root, "diff", "--cached", "--name-only");
      expect(staged).not.toContain(".brain/scratch");
      expect(staged).toContain("notes/trip.md");
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "a write into scratch prunes it, so it never waits for the daily pass",
    async () => {
      ignored();
      mkdirSync(join(root, ".brain/scratch"), { recursive: true });
      const stale = join(root, ".brain/scratch/stale.pdf");
      writeFileSync(stale, "old");
      const old = new Date("2026-07-04T12:00:00Z");
      utimesSync(stale, old, old);
      const clock = makeTempBrain({ empty: true });
      const res = await hygieneCliClock(clock)(
        root,
        ["render", "notes/trip.md", "--format", "html", "--scratch", "--json"],
        "2026-07-12T12:00:00Z",
      ).finally(() => cleanup(clock));
      expect(res.code, res.stderr).toBe(0);
      const output = renderedHtml(res.stdout, "notes/trip.md", "notes/trip.md", "Trip");
      expect(output).toMatch(/^\.brain\/scratch\/trip-20260712T120000000Z-[0-9a-f]{6}\.html$/);
      expect(existsSync(stale)).toBe(false);
      expect(scratchFiles().filter((f) => f.startsWith("trip-"))).toHaveLength(1);
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "two inputs with one basename, and two renders of one input, all keep their own output",
    async () => {
      ignored();
      mkdirSync(join(root, "notes/a"), { recursive: true });
      mkdirSync(join(root, "notes/b"), { recursive: true });
      writeFileSync(join(root, "notes/a/report.md"), "# Report A\n");
      writeFileSync(join(root, "notes/b/report.md"), "# Report B\n");
      const outputs: string[] = [];
      for (const [input, heading] of [
        ["notes/a/report.md", "Report A"],
        ["notes/b/report.md", "Report B"],
        ["notes/a/report.md", "Report A"],
      ]) {
        const res = await render(input, "--scratch");
        expect(res.code, res.stderr).toBe(0);
        const output = renderedHtml(res.stdout, input, input, heading);
        expect(output).toMatch(/^\.brain\/scratch\/report-\d{8}T\d{9}Z-[0-9a-f]{6}\.html$/);
        outputs.push(output);
      }
      expect(new Set(outputs).size).toBe(3);
      // Check the earlier outputs again after the last write.
      expect(readFileSync(join(root, outputs[0]), "utf8")).toContain("<h1>Report A</h1>");
      expect(readFileSync(join(root, outputs[1]), "utf8")).toContain("<h1>Report B</h1>");
      expect(scratchFiles().sort()).toEqual(outputs.map((path) => basename(path)).sort());
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "a scratch linked to a content directory is refused, and nothing lands in the content",
    async () => {
      // A link out of the brain is already refused as an escape; a link to a
      // directory inside it is contained, and is the case the guard exists for:
      // a "scratch" write would otherwise become content.
      ignored();
      // A link takes the scratch directory's place.
      rmSync(join(root, ".brain/scratch"), { recursive: true, force: true });
      symlinkSync(join("..", "notes"), join(root, ".brain/scratch"));
      const res = await render("notes/trip.md", "--scratch");
      expect(res.code).toBe(1);
      expect(res.stderr + res.stdout).toContain("redirected by a symlink");
      expect(readdirSync(join(root, "notes")).filter((f) => f.endsWith(".html"))).toEqual([]);
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "stdin without --out goes to scratch",
    async () => {
      ignored();
      const proc = Bun.spawn(["bun", BRAIN_BIN, "render", "-", "--format", "html", "--json"], {
        env: keylessEnv(root),
        stdout: "pipe",
        stderr: "pipe",
        stdin: new TextEncoder().encode("# From stdin\n"),
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(code, stderr).toBe(0);
      expect(stderr).toBe("");
      const output = renderedHtml(stdout, "(stdin)", null, "From stdin");
      expect(output).toMatch(/^\.brain\/scratch\/render-\d{8}T\d{9}Z-[0-9a-f]{6}\.html$/);
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "an explicit --out into scratch is held to the same rule, and once ignored is the caller's to overwrite",
    async () => {
      const target = ".brain/scratch/x.html";
      const res = await render("notes/trip.md", "--out", target);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("brain doctor --fix");
      expect(scratchFiles()).toEqual([]);
      ignored();
      for (const heading of ["Trip", "Return to Ithaca"]) {
        writeFileSync(join(root, "notes/trip.md"), `# ${heading}\n`);
        const again = await render("notes/trip.md", "--out", target);
        expect(again.code, again.stderr).toBe(0);
        expect(renderedHtml(again.stdout, "notes/trip.md", "notes/trip.md", heading)).toBe(target);
      }
      expect(scratchFiles()).toEqual(["x.html"]);
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "a rule that excludes the files but not the directory is refused, and doctor --fix repairs it",
    async () => {
      writeFileSync(join(root, ".gitignore"), ".brain/scratch/*\n!.brain/scratch/exposed.html\n");
      const target = ".brain/scratch/exposed.html";
      const res = await render("notes/trip.md", "--out", target);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("not gitignored as a directory");
      expect(scratchFiles()).toEqual([]);
      expect(await doctor(true)).toContain("scratch");
      const again = await render("notes/trip.md", "--out", target);
      expect(again.code, again.stderr).toBe(0);
      expect(renderedHtml(again.stdout, "notes/trip.md", "notes/trip.md", "Trip")).toBe(target);
      expect(
        gitResult(root, "check-ignore", "-q", "--no-index", "--", ".brain/scratch/exposed.html")
          .code,
      ).toBe(0);
    },
    CLI_TIMEOUT_MS,
  );

  test(
    "retained pins over the cap do not let the render delete its own reported output (#1691)",
    async () => {
      ignored();
      // A retained conversation pins a file larger than the cap on its own.
      // Sparse: the size counts, no GiB of blocks is allocated.
      const pinned = join(root, ".brain/scratch/voyage-log.bin");
      mkdirSync(join(root, ".brain/scratch"), { recursive: true });
      writeFileSync(pinned, "");
      truncateSync(pinned, SCRATCH_MAX_BYTES + 1);
      const pins = (paths: string[]) => {
        mkdirSync(join(root, ".brain/scratch-pins"), { recursive: true });
        writeFileSync(
          join(root, ".brain/scratch-pins/pins.json"),
          JSON.stringify({ version: 1, ready: true, sessions: { "claude:odysseus": paths } }),
        );
      };
      pins([".brain/scratch/voyage-log.bin"]);

      const res = await runCli(root, [
        "render",
        "notes/trip.md",
        "--format",
        "html",
        "--scratch",
        "--json",
      ]);
      expect(res.code).toBe(0);
      const out = JSON.parse(res.stdout) as { output: string; bytes: number };
      // The writer's own cleanup kept what it reported.
      expect(existsSync(join(root, out.output))).toBe(true);
      expect(readFileSync(join(root, out.output), "utf8")).toContain("<h1>Trip</h1>");
      expect(statSync(join(root, out.output)).size).toBe(out.bytes);
      expect(statSync(pinned).size).toBe(SCRATCH_MAX_BYTES + 1);

      // The protection lasted only for that call: an ordinary prune applies
      // the size policy to the still-unlinked output and reports the overage.
      const prune = await runCli(root, ["scratch", "prune", "--json"]);
      expect(prune.code).toBe(0);
      expect(JSON.parse(prune.stdout)).toEqual({
        action: "prune",
        removed: [{ path: out.output, bytes: out.bytes, reason: "size" }],
        failed: [],
        files: 1,
        bytes: SCRATCH_MAX_BYTES + 1,
        pinned: { files: 1, bytes: SCRATCH_MAX_BYTES + 1 },
        overageBytes: 1,
      });
      expect(existsSync(join(root, out.output))).toBe(false);
      expect(existsSync(pinned)).toBe(true);

      // Linked by a retained answer, a later output survives an ordinary prune.
      const again = await render("notes/trip.md", "--scratch");
      expect(again.code, again.stderr).toBe(0);
      const kept = renderedHtml(again.stdout, "notes/trip.md", "notes/trip.md", "Trip");
      pins([".brain/scratch/voyage-log.bin", kept]);
      const pinnedPrune = await runCli(root, ["scratch", "prune", "--json"]);
      expect(pinnedPrune.code).toBe(0);
      const keptBytes = statSync(join(root, kept)).size;
      const bytes = SCRATCH_MAX_BYTES + 1 + keptBytes;
      expect(JSON.parse(pinnedPrune.stdout)).toEqual({
        action: "prune",
        removed: [],
        failed: [],
        files: 2,
        bytes,
        pinned: { files: 2, bytes },
        overageBytes: keptBytes + 1,
      });
      expect(existsSync(join(root, kept))).toBe(true);
    },
    CLI_TIMEOUT_MS,
  );
});

describe("render --out outside scratch", () => {
  test("never writes through a link: a --out that is a symlink to a note is refused, and the note is untouched", async () => {
    symlinkSync("trip.md", join(root, "notes", "link.html"));
    const res = await runCli(root, [
      "render",
      "notes/trip.md",
      "--format",
      "html",
      "--out",
      "notes/link.html",
    ]);
    expect(res.code).toBe(1);
    expect(res.stderr + res.stdout).toContain("symlink");
    expect(readFileSync(join(root, "notes", "trip.md"), "utf8")).toBe("# Trip\n");
  });
});

describe("brain doctor", () => {
  test(
    "reports the scratch check, and --fix is idempotent",
    async () => {
      await doctor();
      expect(await doctor(true)).toContain("scratch");
      const ignore = readFileSync(join(root, ".gitignore"), "utf8");
      expect(ignore.split("\n").filter((l) => l === ".brain/scratch/")).toHaveLength(1);
      const second = await doctor(true);
      expect(second).toEqual(expect.any(Array));
      expect(second).not.toContain("scratch");
      expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(ignore);
    },
    CLI_TIMEOUT_MS,
  );
});

import {
  launchFixtureAgentWorker as launchAgentWorker,
  prepareFixtureWorkerSandbox as prepareWorkerSandbox,
} from "./helpers/worker-startup-view-fixture.js";
import { describe, expect, spyOn, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import {
  appendFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  WORKER_SCRATCH,
  WORKER_STATE,
  workerCommand,
  workerTmpMounts,
} from "../src/server/worker-launcher";
import { rewriteLinkDestinations } from "@schlessera/brain-ui-sdk/internal";
import {
  createTurnTempPromoter,
  type TurnTempPromoterOptions,
} from "../src/server/worker-turn-temp";
import { registerIdentityReadRoot } from "../src/server/worker-identity-reader";

const ROOT = resolve(import.meta.dir, "../../..");
const TURN = "5e1c7a2b-0d3f-4b8e-9a61-7c2d4e5f6a7b";
const LINUX = process.platform === "linux" && Boolean(Bun.which("bwrap"));
/** A small allowance, so a test can fill it quickly. */
const ALLOWANCE = 8 * 1024 * 1024;

/** A brain on the repository's disk, so turn temp can never share its device. */
function createFixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/turn-temp-"));
  const brain = join(root, "brain"),
    home = join(root, "home"),
    outside = join(root, "outside");
  mkdirSync(join(brain, ".brain/scratch"), { recursive: true });
  mkdirSync(join(brain, "notes"));
  mkdirSync(home);
  mkdirSync(outside);
  writeFileSync(join(brain, ".gitignore"), ".brain/scratch/\n");
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Penelope\n");
  writeFileSync(join(outside, "host-secret.txt"), "Polyphemus: never copied.\n");
  // What the promoter reads as the worker's /tmp: in production the root of
  // the held descriptor to its private tmpfs; any directory works the same.
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  const ownedCleanups: Array<() => void> = [() => rmSync(root, { recursive: true, force: true })];
  return {
    root,
    brain,
    home,
    outside,
    tmp,
    onCleanup(fn: () => void) {
      ownedCleanups.push(fn);
    },
    cleanup() {
      for (const fn of ownedCleanups.splice(0).reverse()) fn();
    },
  };
}

function withFixture<T>(body: (f: ReturnType<typeof createFixture>) => T): T {
  const f = createFixture();
  try {
    const result = body(f);
    if (result instanceof Promise) {
      return result.finally(() => f.cleanup()) as T;
    }
    f.cleanup();
    return result;
  } catch (error) {
    f.cleanup();
    throw error;
  }
}

function promoter(f: { brain: string; tmp: string }, extra: Partial<TurnTempPromoterOptions> = {}) {
  return createTurnTempPromoter({
    brain: f.brain,
    tmp: f.tmp,
    turnId: TURN,
    scratch: WORKER_SCRATCH,
    scratchWritable: true,
    ...extra,
  });
}

/** Turn-temp paths as the host holds them. */
const inTmp = (tmp: string, rel: string) => join(tmp, rel);
const promotedDir = (brain: string) => join(brain, ".brain/scratch/turns", TURN);

/** Every file below `dir`, relative, to prove nothing else was written. */
function tree(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name),
      rel = prefix ? `${prefix}/${name}` : name;
    return lstatSync(path).isDirectory() ? tree(path, rel) : [rel];
  });
}

/** Runs a real worker with a size-limited turn temp; resolves once it has exited, with its output. */
async function run(
  f: ReturnType<typeof createFixture>,
  program: string,
  extra: { stateBytes?: number } = {},
) {
  const sandbox = prepareWorkerSandbox(f.brain);
  const worker = launchAgentWorker({
    brainPath: f.brain,
    command: [process.execPath, "-e", program],
    env: { HOME: f.home },
    sandbox,
    turnTempBytes: ALLOWANCE,
    ...extra,
  });
  f.onCleanup(() => {
    worker.turnTemp?.close();
    worker.state?.close();
  });
  worker.stdin.end();
  const [code, output, errors] = await Promise.all([
    worker.exited,
    new Response(worker.stdout as unknown as ReadableStream).text(),
    new Response(worker.stderr as unknown as ReadableStream).text(),
  ]);
  return { code, output, errors, worker, sandbox };
}

describe("turn temp held-root refusal gates (#1655, #1703)", () => {
  test.concurrent.skipIf(!LINUX)(
    "the held-root gate refuses the host tmpfs even when its size equals admission",
    async () =>
      withFixture(async (f) => {
        // Keep real status and private PID-namespace proof, but deliberately
        // rebind the outer /tmp, a tmpfs of exactly the admitted size.
        const program = `import { launchFixtureAgentWorker as launchAgentWorker, prepareFixtureWorkerSandbox as prepareWorkerSandbox } from ${JSON.stringify(join(ROOT, "packages/host-runtime/tests/helpers/worker-startup-view-fixture.ts"))};
      const spawn = Bun.spawn.bind(Bun);
      Bun.spawn = (command, options) => {
        if (options?.env?.BRAIN_WORKER_LAUNCH) {
          const launch = JSON.parse(options.env.BRAIN_WORKER_LAUNCH);
          launch.argv.splice(launch.argv.indexOf('--size'), 4, '--bind', '/tmp', '/tmp');
          options = {...options, env:{...options.env,BRAIN_WORKER_LAUNCH:JSON.stringify(launch)}};
        }
        return spawn(command, options);
      };
      let worker;
      try {
        worker = launchAgentWorker({brainPath:${JSON.stringify(f.brain)},command:['/bin/true'],env:{},turnTempBytes:${ALLOWANCE}});
        console.log(JSON.stringify({refused:false}));
      } catch(error) { console.log(JSON.stringify({refused:true,message:error.message})); }
      finally { Bun.spawn=spawn; worker?.kill('SIGKILL'); worker?.turnTemp?.close(); }`;
        const child = Bun.spawn(
          [
            "bwrap",
            "--unshare-net",
            "--unshare-pid",
            "--bind",
            "/",
            "/",
            "--size",
            String(ALLOWANCE),
            "--tmpfs",
            "/tmp",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            process.execPath,
            "--no-env-file",
            "-e",
            program,
          ],
          // The new child /tmp hides any inherited TMPDIR beneath the outer /tmp.
          {
            env: { ...process.env, TMPDIR: "/tmp" },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 20_000,
          },
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(exitCode, stderr).toBe(0);
        const receipt = JSON.parse(stdout.trim());
        expect(receipt.refused, "the held descriptor must not name the host's /tmp").toBe(true);
        expect(receipt.message).toContain("private turn-temp tmpfs");
      }),
  );

  test.concurrent.skipIf(!LINUX)(
    "the held-root gate refuses a private tmpfs whose size differs from admission",
    () =>
      withFixture((f) => {
        const spawn = Bun.spawn.bind(Bun);
        const altered = spyOn(Bun, "spawn").mockImplementation(((command: any, options: any) => {
          if (options?.env?.BRAIN_WORKER_LAUNCH) {
            const launch = JSON.parse(options.env.BRAIN_WORKER_LAUNCH);
            launch.argv[launch.argv.indexOf("--size") + 1] = String(ALLOWANCE + 4096);
            options = {
              ...options,
              env: { ...options.env, BRAIN_WORKER_LAUNCH: JSON.stringify(launch) },
            };
          }
          return spawn(command, options);
        }) as typeof Bun.spawn);
        let worker: ReturnType<typeof launchAgentWorker> | undefined;
        try {
          expect(() => {
            worker = launchAgentWorker({
              brainPath: f.brain,
              command: [process.execPath, "-e", "console.log('unexpected-worker')"],
              env: {},
              sandbox: prepareWorkerSandbox(f.brain, {}),
              turnTempBytes: ALLOWANCE,
            });
          }).toThrow("private turn-temp tmpfs was not mounted in time");
        } finally {
          altered.mockRestore();
          worker?.kill("SIGKILL");
          worker?.turnTemp?.close();
        }
      }),
  );
});

describe("turn temp (#1655, #1703)", () => {
  test.skipIf(!LINUX)(
    "a real worker's /tmp is a private tmpfs of exactly the allowance; the server promotes from it after exit",
    async () =>
      withFixture(async (f) => {
        const program = `import * as fs from "node:fs";
      const scratch = process.env.BRAIN_WORKER_SCRATCH;
      const tmp = fs.statfsSync("/tmp");
      fs.writeFileSync(scratch + "/report.pdf", "Odysseus: the voyage report.");
      fs.mkdirSync("/tmp/ithaca"); fs.writeFileSync("/tmp/ithaca/plan.txt", "Return home.");
      fs.mkdirSync(process.env.XDG_CACHE_HOME + "/tool", { recursive: true });
      // $HOME stays the host's, read-only: there is no per-turn home overlay.
      let home = "written";
      try { fs.writeFileSync(process.env.HOME + "/letter.md", "Dear Penelope."); } catch (error) { home = error.code; }
      console.log(JSON.stringify({ scratch, size: tmp.blocks * tmp.bsize, type: tmp.type, home, cache: process.env.XDG_CACHE_HOME }));`;
        const { code, output, worker } = await run(f, program);
        expect(code).toBe(0);
        expect(JSON.parse(output)).toEqual({
          scratch: WORKER_SCRATCH,
          size: ALLOWANCE,
          type: 0x01021994,
          home: "EROFS",
          cache: "/tmp/brain-worker-home/cache",
        });
        expect(existsSync(join(f.home, "letter.md"))).toBe(false);
        // Nothing of the turn reached the host: not its /tmp, not the fixture.
        expect(readdirSync(f.tmp)).toEqual([]);
        const root = worker.turnTemp!.root;
        expect(statfsSync(root).blocks * statfsSync(root).bsize).toBe(ALLOWANCE);
        expect(readFileSync(join(root, "ithaca/plan.txt"), "utf8")).toBe("Return home.");

        const p = promoter({ brain: f.brain, tmp: root });
        const answer = [
          'Here is [the report](/tmp/brain-worker-scratch/report.pdf) and ![plan](</tmp/ithaca/plan.txt> "plan").',
          "Again: [report](file:///tmp/brain-worker-scratch/report.pdf#page=2).",
          `Elsewhere: [home](${f.home}/.gitconfig) and [home again](~/.gitconfig).`,
          "Kept: [scratch](.brain/scratch/map.png), [note](notes/ithaca.md) and [brain](" +
            f.brain +
            "/notes/ithaca.md).",
          "```sh\ncat [x](/tmp/ithaca/plan.txt)\n```",
        ].join("\n");
        const stored = p.rewrite(answer);
        const dest = `.brain/scratch/turns/${TURN}`;
        expect(stored).toBe(
          [
            `Here is [the report](${dest}/report.pdf) and ![plan](${dest}/plan.txt "plan").`,
            `Again: [report](${dest}/report.pdf#page=2).`,
            `Elsewhere: [home](${f.home}/.gitconfig) and [home again](~/.gitconfig).`,
            "Kept: [scratch](.brain/scratch/map.png), [note](notes/ithaca.md) and [brain](" +
              f.brain +
              "/notes/ithaca.md).",
            "```sh\ncat [x](/tmp/ithaca/plan.txt)\n```",
          ].join("\n"),
        );
        expect(stored).not.toMatch(/promot|turn temp|copied/i);
        expect(readFileSync(join(promotedDir(f.brain), "report.pdf"), "utf8")).toBe(
          "Odysseus: the voyage report.",
        );
        expect(p.records).toEqual([
          {
            kind: "promotion",
            source: "/tmp/brain-worker-scratch/report.pdf",
            destination: `${dest}/report.pdf`,
            bytes: 28,
            originalLink: "/tmp/brain-worker-scratch/report.pdf",
            rewrittenLink: `${dest}/report.pdf`,
            aliases: [
              {
                originalLink: "file:///tmp/brain-worker-scratch/report.pdf#page=2",
                rewrittenLink: `${dest}/report.pdf#page=2`,
              },
            ],
          },
          {
            kind: "promotion",
            source: "/tmp/ithaca/plan.txt",
            destination: `${dest}/plan.txt`,
            bytes: 12,
            originalLink: "</tmp/ithaca/plan.txt>",
            rewrittenLink: `${dest}/plan.txt`,
          },
        ]);
        expect(tree(join(f.brain, ".brain/scratch")).sort()).toEqual([
          `turns/${TURN}/plan.txt`,
          `turns/${TURN}/report.pdf`,
        ]);
        // What the host sends a live view (#1698), applied with the client's
        // function, turns the streamed answer into exactly the stored one.
        const links = new Map(
          p.records
            .flatMap((r) => (r.kind === "promotion" ? [r, ...(r.aliases ?? [])] : []))
            .map((link) => [link.originalLink, link.rewrittenLink]),
        );
        expect(
          rewriteLinkDestinations(answer, (destination) => links.get(destination) ?? destination),
        ).toBe(stored);
      }),
  );

  test.skipIf(!LINUX)(
    "one worker filling its turn temp leaves another worker's turn temp and the host untouched",
    async () =>
      withFixture(async (f) => {
        const hostBefore = statfsSync("/dev/shm").bavail;
        const filler = `import * as fs from "node:fs";
      let written = 0;
      try { for (;;) { fs.appendFileSync("/tmp/flood.bin", Buffer.alloc(1 << 20, 79)); written += 1 << 20; } }
      catch (error) { console.log(JSON.stringify({ code: error.code, written })); }`;
        const quiet = `import * as fs from "node:fs";
      fs.writeFileSync(process.env.BRAIN_WORKER_SCRATCH + "/note.txt", "Ithaca.");
      const tmp = fs.statfsSync("/tmp");
      console.log(JSON.stringify({ free: tmp.bavail * tmp.bsize, entries: fs.readdirSync("/tmp").sort() }));`;
        const [full, other] = await Promise.all([run(f, filler), run(f, quiet)]);
        const flooded = JSON.parse(full.output);
        expect(flooded.code).toBe("ENOSPC");
        expect(flooded.written).toBeLessThanOrEqual(ALLOWANCE);
        expect(flooded.written).toBeGreaterThan(ALLOWANCE / 2);
        expect(full.worker.turnTemp!.space().free).toBeLessThan(1024 * 1024);
        const quietState = JSON.parse(other.output);
        expect(quietState.entries).not.toContain("flood.bin");
        expect(quietState.free).toBeGreaterThan(ALLOWANCE - 1024 * 1024);
        expect(
          readFileSync(join(other.worker.turnTemp!.root, "brain-worker-scratch/note.txt"), "utf8"),
        ).toBe("Ithaca.");
        // The host's own tmpfs did not absorb the flood.
        expect(
          Math.abs(statfsSync("/dev/shm").bavail - hostBefore) * statfsSync("/dev/shm").bsize,
        ).toBeLessThan(ALLOWANCE / 2);
        expect(readdirSync(f.tmp)).toEqual([]);
      }),
  );

  test.skipIf(!LINUX)(
    "links a worker plants in its turn temp mid-turn are refused after exit, through the held descriptor",
    async () =>
      withFixture(async (f) => {
        const program = `import * as fs from "node:fs";
      const s = process.env.BRAIN_WORKER_SCRATCH;
      fs.symlinkSync(${JSON.stringify(join(f.outside, "host-secret.txt"))}, s + "/secret.txt");
      fs.symlinkSync(${JSON.stringify(f.outside)}, s + "/outside");
      fs.symlinkSync("/proc/self/root/etc", s + "/etc");
      fs.writeFileSync(s + "/twice.txt", "Scylla and Charybdis.");
      fs.linkSync(s + "/twice.txt", s + "/twice-again.txt");
      fs.mkdirSync(s + "/cave");
      fs.symlinkSync(s + "/cave", "/tmp/cave-link");`;
        const { code, worker } = await run(f, program);
        expect(code).toBe(0);
        const p = promoter({ brain: f.brain, tmp: worker.turnTemp!.root });
        const answer =
          ["secret.txt", "outside/host-secret.txt", "etc/hostname", "twice.txt", "cave"]
            .map((name) => `[${name}](/tmp/brain-worker-scratch/${name})`)
            .join(" ") + " [c](/tmp/cave-link/x)";
        expect(p.rewrite(answer)).toBe(answer);
        expect(
          p.records.map((r) =>
            r.kind === "promotion_refused"
              ? [r.source.split("/").slice(-2).join("/"), r.reason]
              : r.kind,
          ),
        ).toEqual([
          ["brain-worker-scratch/secret.txt", "symlink"],
          ["outside/host-secret.txt", "symlink"],
          ["etc/hostname", "symlink"],
          ["brain-worker-scratch/twice.txt", "multiple_links"],
          ["brain-worker-scratch/cave", "not_regular_file"],
          ["cave-link/x", "symlink"],
        ]);
        expect(tree(join(f.brain, ".brain/scratch"))).toEqual([]);
        expect(readFileSync(join(f.outside, "host-secret.txt"), "utf8")).toBe(
          "Polyphemus: never copied.\n",
        );
      }),
  );

  test.skipIf(!LINUX)(
    "runtime state mounted below /tmp is never read as turn temp, even unexcluded",
    async () =>
      withFixture(async (f) => {
        const program = `import * as fs from "node:fs";
      // Published by rename: the test polls for the file and then reads it.
      fs.writeFileSync(${JSON.stringify(WORKER_STATE)} + "/transcript.jsonl.tmp", "Calypso: private.");
      fs.renameSync(${JSON.stringify(WORKER_STATE)} + "/transcript.jsonl.tmp", ${JSON.stringify(WORKER_STATE)} + "/transcript.jsonl");
      // Wait until the server has read: the state mount only exists while the namespace lives.
      await Bun.stdin.text();`;
        const sandbox = prepareWorkerSandbox(f.brain);
        const worker = launchAgentWorker({
          brainPath: f.brain,
          command: [process.execPath, "-e", program],
          env: { HOME: f.home },
          sandbox,
          turnTempBytes: ALLOWANCE,
          stateBytes: 4 * 1024 * 1024,
        });
        f.onCleanup(() => {
          worker.kill("SIGKILL");
          worker.turnTemp?.close();
          worker.state?.close();
        });
        const state = worker.state!.root;
        await until(
          () => existsSync(join(state, "transcript.jsonl")),
          "worker transcript.jsonl",
          5_000,
        );
        expect(readFileSync(join(state, "transcript.jsonl"), "utf8")).toBe("Calypso: private.");
        // No exclusion: only the mount boundary keeps the promotion out of runtime state.
        const p = promoter({ brain: f.brain, tmp: worker.turnTemp!.root });
        expect(p.rewrite(`[t](${WORKER_STATE}/transcript.jsonl)`)).toBe(
          `[t](${WORKER_STATE}/transcript.jsonl)`,
        );
        expect(p.records).toMatchObject([{ kind: "promotion_refused", reason: "missing" }]);
        expect(tree(join(f.brain, ".brain/scratch"))).toEqual([]);
        worker.stdin.end();
        expect(await worker.exited).toBe(0);
      }),
  );

  test("a symlink (to a host file or a directory), a hardlink, a directory and a missing file are refused", () =>
    withFixture((f) => {
      const scratch = inTmp(f.tmp, "brain-worker-scratch");
      mkdirSync(scratch);
      symlinkSync(join(f.outside, "host-secret.txt"), join(scratch, "secret.txt"));
      symlinkSync(f.outside, join(scratch, "outside"));
      writeFileSync(join(scratch, "twice.txt"), "Scylla and Charybdis.");
      linkSync(join(scratch, "twice.txt"), join(scratch, "twice-again.txt"));
      mkdirSync(join(scratch, "cave"));
      const p = promoter(f);
      const answer = ["secret.txt", "outside/host-secret.txt", "twice.txt", "cave", "absent.txt"]
        .map((name) => `[${name}](/tmp/brain-worker-scratch/${name})`)
        .join(" ");
      expect(p.rewrite(answer)).toBe(answer);
      expect(
        p.records.map((r) =>
          r.kind === "promotion_refused" ? [r.source.split("/").pop(), r.reason] : r.kind,
        ),
      ).toEqual([
        ["secret.txt", "symlink"],
        ["host-secret.txt", "symlink"],
        ["twice.txt", "multiple_links"],
        ["cave", "not_regular_file"],
        ["absent.txt", "missing"],
      ]);
      expect(p.records[2]).toMatchObject({
        originalLink: "/tmp/brain-worker-scratch/twice.txt",
        bytes: 21,
        limitBytes: null,
      });
      expect(tree(join(f.brain, ".brain/scratch"))).toEqual([]);
      expect(readFileSync(join(f.outside, "host-secret.txt"), "utf8")).toBe(
        "Polyphemus: never copied.\n",
      );
    }));

  test("a file that grows past the bound while it is copied is refused, and no partial copy stays", () =>
    withFixture((f) => {
      mkdirSync(inTmp(f.tmp, "brain-worker-scratch"));
      const source = inTmp(f.tmp, "brain-worker-scratch/log.txt");
      writeFileSync(source, "x".repeat(1000));
      const p = promoter(f, {
        limits: { fileBytes: 4096 },
        beforeCopy: () => appendFileSync(source, "y".repeat(8192)),
      });
      expect(p.rewrite("[log](/tmp/brain-worker-scratch/log.txt)")).toBe(
        "[log](/tmp/brain-worker-scratch/log.txt)",
      );
      expect(p.records).toEqual([
        {
          kind: "promotion_refused",
          source: "/tmp/brain-worker-scratch/log.txt",
          originalLink: "/tmp/brain-worker-scratch/log.txt",
          reason: "file_too_large",
          bytes: expect.any(Number),
          limitBytes: 4096,
        },
      ]);
      expect((p.records[0] as { bytes: number }).bytes).toBeGreaterThan(4096);
      expect(tree(promotedDir(f.brain))).toEqual([]);
    }));

  test("the per-file, per-turn and file-count bounds refuse before copying", () =>
    withFixture((f) => {
      mkdirSync(inTmp(f.tmp, "notes"));
      for (const [name, bytes] of [
        ["big.bin", 5000],
        ["a.txt", 1500],
        ["b.txt", 1500],
        ["c.txt", 10],
      ] as const) {
        writeFileSync(inTmp(f.tmp, `notes/${name}`), "o".repeat(bytes));
      }
      const p = promoter(f, { limits: { fileBytes: 4096, turnBytes: 2048, files: 2 } });
      const text = p.rewrite(
        "[big](/tmp/notes/big.bin) [a](/tmp/notes/a.txt) [b](/tmp/notes/b.txt) [c](/tmp/notes/c.txt)",
      );
      expect(text).toBe(
        `[big](/tmp/notes/big.bin) [a](.brain/scratch/turns/${TURN}/a.txt) [b](/tmp/notes/b.txt) [c](.brain/scratch/turns/${TURN}/c.txt)`,
      );
      expect(
        p.records.map((r) =>
          r.kind === "promotion" ? "promoted" : [r.reason, r.bytes, r.limitBytes],
        ),
      ).toEqual([
        ["file_too_large", 5000, 4096],
        "promoted",
        ["turn_too_large", 1500, 2048],
        "promoted",
      ]);
      writeFileSync(inTmp(f.tmp, "notes/d.txt"), "d");
      p.rewrite("[d](/tmp/notes/d.txt)");
      expect(p.records.at(-1)).toMatchObject({
        reason: "turn_too_large",
        bytes: null,
        limitBytes: null,
      });
    }));

  test("a symlinked destination directory is refused and nothing is written outside scratch", () =>
    withFixture((f) => {
      mkdirSync(inTmp(f.tmp, "brain-worker-scratch"));
      writeFileSync(inTmp(f.tmp, "brain-worker-scratch/report.pdf"), "Odysseus.");
      // A worker with writable scratch could plant this during its turn.
      symlinkSync(f.outside, join(f.brain, ".brain/scratch/turns"));
      const p = promoter(f);
      expect(p.rewrite("[r](/tmp/brain-worker-scratch/report.pdf)")).toBe(
        "[r](/tmp/brain-worker-scratch/report.pdf)",
      );
      expect(p.records).toMatchObject([{ kind: "promotion_refused", reason: "io_error" }]);
      expect(readdirSync(f.outside)).toEqual(["host-secret.txt"]);
    }));

  test("unusable scratch refuses every promotion by name; names are sanitized and kept apart", () =>
    withFixture((f) => {
      mkdirSync(inTmp(f.tmp, "a"));
      mkdirSync(inTmp(f.tmp, "b"));
      writeFileSync(inTmp(f.tmp, "a/Voyage Report.pdf"), "1");
      writeFileSync(inTmp(f.tmp, "b/Voyage Report.pdf"), "2");
      const off = promoter(f, { scratchWritable: false });
      off.rewrite("[r](</tmp/a/Voyage Report.pdf>)");
      expect(off.records).toMatchObject([{ reason: "scratch_unavailable" }]);
      const p = promoter(f);
      expect(
        p.rewrite(
          "[1](/tmp/a/Voyage%20Report.pdf) [2](</tmp/b/Voyage Report.pdf>) [1 again]($BRAIN_WORKER_SCRATCH/../a/Voyage%20Report.pdf)",
        ),
      ).toBe(
        `[1](.brain/scratch/turns/${TURN}/Voyage-Report.pdf) [2](.brain/scratch/turns/${TURN}/Voyage-Report-2.pdf) [1 again](.brain/scratch/turns/${TURN}/Voyage-Report.pdf)`,
      );
      expect(p.records).toHaveLength(2);
      expect(readFileSync(join(promotedDir(f.brain), "Voyage-Report-2.pdf"), "utf8")).toBe("2");
    }));

  test("a destination with parentheses is read whole, and excluded runtime state is never promoted", () =>
    withFixture((f) => {
      mkdirSync(inTmp(f.tmp, "brain-worker-scratch/pi-state"), { recursive: true });
      writeFileSync(inTmp(f.tmp, "report"), "decoy");
      writeFileSync(inTmp(f.tmp, "report(v1).pdf"), "Odysseus v1.");
      writeFileSync(inTmp(f.tmp, "brain-worker-scratch/pi-state/auth.json"), '{"key":"Cyclops"}');
      const p = promoter(f, { exclude: ["/tmp/brain-worker-scratch/pi-state"] });
      const state = "[login](/tmp/brain-worker-scratch/pi-state/auth.json)";
      expect(
        p.rewrite(`[v1](/tmp/report(v1).pdf "Version one") [bad](/tmp/report(v1).pdfx%) ${state}`),
      ).toBe(
        `[v1](.brain/scratch/turns/${TURN}/report-v1.pdf "Version one") [bad](/tmp/report(v1).pdfx%) ${state}`,
      );
      expect(readFileSync(join(promotedDir(f.brain), "report-v1.pdf"), "utf8")).toBe(
        "Odysseus v1.",
      );
      expect(p.records.map((r) => [r.kind, r.source])).toEqual([
        ["promotion", "/tmp/report(v1).pdf"],
        ["promotion_refused", "/tmp/report(v1).pdfx%"],
      ]);
      // Line endings Markdown allows inside the parentheses, and nested parentheses.
      writeFileSync(inTmp(f.tmp, "chart(v(2)).png"), "chart");
      writeFileSync(inTmp(f.tmp, "log.txt"), "log");
      expect(p.rewrite('![c](\n/tmp/chart(v(2)).png\n) [l](</tmp/log.txt>\n"Log")')).toBe(
        `![c](\n.brain/scratch/turns/${TURN}/chart-v-2.png\n) [l](.brain/scratch/turns/${TURN}/log.txt\n"Log")`,
      );
    }));

  test.skipIf(!LINUX)(
    "the launch mounts /tmp at exactly the allowance, with scratch inside it and no home overlay",
    () =>
      withFixture((f) => {
        const sandbox = prepareWorkerSandbox(f.brain);
        const argv = workerCommand({
          brainPath: f.brain,
          command: [process.execPath],
          env: { HOME: f.home },
          sandbox,
          turnTempBytes: ALLOWANCE,
        });
        const at = argv.indexOf("--size");
        expect(argv.slice(at, at + 4)).toEqual(["--size", String(ALLOWANCE), "--tmpfs", "/tmp"]);
        expect(argv).toEqual(expect.arrayContaining(["--dir", WORKER_SCRATCH]));
        expect(argv).not.toContain("--overlay");
        expect(argv).not.toContain("--tmp-overlay");
        expect(argv.join(" ")).not.toContain(` --bind ${f.home}`);
        expect(() =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            turnTempBytes: ALLOWANCE + 1,
          }),
        ).toThrow("turn-temp allowance");
        expect(() =>
          workerCommand({
            brainPath: f.brain,
            command: [process.execPath],
            env: {},
            turnTempBytes: ALLOWANCE,
            scratchPath: f.outside,
          }),
        ).toThrow("size-limited /tmp");
      }),
  );

  // #6064 item 1: what a launch mounts below /tmp is read from its own bubblewrap command.
  test("the places below /tmp a bubblewrap command mounts something of the host's at, and none it cannot read to its end", () => {
    const BWRAP = "/usr/bin/bwrap";
    const argv = [
      "/usr/bin/python3",
      "-I",
      BWRAP,
      "--unshare-user",
      "--ro-bind",
      "/",
      "/",
      "--size",
      "8388608",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      "/opt/odysseus/bun",
      "/tmp/odysseus-bunx/bin/bun",
      "--ro-bind",
      "/opt/odysseus/bun",
      "/tmp/./odysseus-bunx//bin/bun",
      "--dir",
      "/tmp/brain-worker-scratch",
      "--tmpfs",
      "/tmp/brain-worker-empty-home",
      "--remount-ro",
      "/tmp/brain-worker-empty-home",
      "--symlink",
      "/srv/ithaca",
      "/tmp/odysseus-link",
      "--setenv",
      "PATH",
      "--bind",
      "--chmod",
      "0755",
      "/tmp/brain-worker-scratch",
      "--overlay",
      "/srv/upper",
      "/srv/work",
      "/tmp/odysseus-overlay",
      "--proc",
      "/proc",
      "--chdir",
      "/srv/ithaca",
      "--",
      "/bin/sh",
      "--ro-bind",
      "/srv/ithaca",
      "/tmp/payload-word",
    ];
    expect(workerTmpMounts(argv, BWRAP), "TMP_MOUNTS_FROM_COMMAND").toEqual([
      "/tmp/odysseus-bunx/bin/bun",
      "/tmp/odysseus-link",
      "/tmp/odysseus-overlay",
    ]);
    // A command with no `--` ends at its first word that is no option.
    expect(
      workerTmpMounts(
        [BWRAP, "--ro-bind", "/a", "/tmp/a", "/bin/true", "--bind", "/b", "/tmp/b"],
        BWRAP,
      ),
      "TMP_MOUNTS_END_AT_COMMAND",
    ).toEqual(["/tmp/a"]);
    // What cannot be read to its end says nothing.
    expect(
      workerTmpMounts([BWRAP, "--odysseus", "/tmp/a", "--"], BWRAP),
      "TMP_MOUNTS_UNKNOWN_OPTION",
    ).toBe(undefined);
    expect(workerTmpMounts([BWRAP, "--ro-bind", "/a"], BWRAP), "TMP_MOUNTS_TRUNCATED").toBe(
      undefined,
    );
    expect(
      workerTmpMounts([BWRAP, "--ro-bind", "/a", "/tmp/a"], BWRAP),
      "TMP_MOUNTS_NO_COMMAND",
    ).toBe(undefined);
    expect(workerTmpMounts(["/bin/sh", "--", "/bin/true"], BWRAP), "TMP_MOUNTS_NO_BWRAP").toBe(
      undefined,
    );
  });

  test.skipIf(!LINUX)(
    "a launch's command reads to its end, with each runtime path below /tmp at both names it binds and nothing of turn temp's own",
    () =>
      withFixture((f) => {
        const install = realpathSync(mkdtempSync("/tmp/odysseus-bunx-"));
        f.onCleanup(() => rmSync(install, { recursive: true, force: true }));
        mkdirSync(join(install, "real"));
        writeFileSync(join(install, "real/voyage.js"), "");
        symlinkSync(join(install, "real"), join(install, "link"));
        for (const profile of ["governed", "strict"] as const) {
          const sandbox = prepareWorkerSandbox(f.brain);
          const argv = workerCommand({
            brainPath: f.brain,
            command: [process.execPath, join(install, "link/voyage.js")],
            env: { HOME: f.home },
            sandbox: { ...sandbox, profile },
            turnTempBytes: ALLOWANCE,
            stateBytes: ALLOWANCE,
          });
          const mounts = workerTmpMounts(argv);
          expect(mounts, `TMP_MOUNTS_LAUNCH_READS ${profile}`).toEqual(
            expect.arrayContaining([
              join(install, "link/voyage.js"),
              join(install, "real/voyage.js"),
            ]),
          );
          expect(
            mounts!.filter((path) =>
              [WORKER_SCRATCH, WORKER_STATE, "/tmp/brain-worker-home"].some(
                (own) => path === own || path.startsWith(`${own}/`),
              ),
            ),
            `TMP_MOUNTS_LAUNCH_NOT_OWN ${profile}`,
          ).toEqual([]);
        }
      }),
  );

  // #6064 item 1: a runtime path the launcher derives from the command, which no plan names, can sit below /tmp.
  test.skipIf(!LINUX)(
    "a launched worker reports each place below /tmp it mounts something of the host's at, by both names, and none of its own",
    () =>
      withFixture(async (f) => {
        const install = realpathSync(mkdtempSync("/tmp/odysseus-bunx-"));
        f.onCleanup(() => rmSync(install, { recursive: true, force: true }));
        mkdirSync(join(install, "real"));
        writeFileSync(join(install, "real/voyage.js"), 'process.stdout.write("Ithaca");');
        symlinkSync(join(install, "real"), join(install, "link"));
        const script = join(install, "link/voyage.js");
        const worker = launchAgentWorker({
          brainPath: f.brain,
          command: [process.execPath, script],
          env: { HOME: f.home },
          sandbox: prepareWorkerSandbox(f.brain),
          turnTempBytes: ALLOWANCE,
        });
        f.onCleanup(() => {
          worker.turnTemp?.close();
          worker.state?.close();
        });
        worker.stdin.end();
        const [code, output] = await Promise.all([
          worker.exited,
          new Response(worker.stdout as unknown as ReadableStream).text(),
        ]);
        expect(code, "LAUNCH_TMP_MOUNTS_WORKER_RAN").toBe(0);
        expect(output, "LAUNCH_TMP_MOUNTS_WORKER_OUTPUT").toBe("Ithaca");
        expect(worker.tmpMounts, "LAUNCH_TMP_MOUNTS_BOTH_NAMES").toEqual(
          expect.arrayContaining([script, join(install, "real/voyage.js")]),
        );
        // Turn temp's own places are directories and tmpfs of the worker's, never the host's.
        expect(
          worker.tmpMounts!.filter((path) =>
            [WORKER_SCRATCH, "/tmp/brain-worker-home"].some(
              (own) => path === own || path.startsWith(`${own}/`),
            ),
          ),
          "LAUNCH_TMP_MOUNTS_NOT_OWN",
        ).toEqual([]);
        expect(
          worker.tmpMounts!.every((path) => path.startsWith("/tmp/")),
          "LAUNCH_TMP_MOUNTS_BELOW_TMP",
        ).toBe(true);
      }),
  );
});

describe("a host's gate on promotion (#6062 review F1)", () => {
  const THREAD = "19a0c3d2e4f50601";
  const ANSWER =
    "[ids](/tmp/brain-worker-scratch/ids.md) [voyage](/tmp/brain-worker-scratch/report.pdf)";
  /** Turn temp holding a file with the thread's id and a clean one. */
  function seed(f: ReturnType<typeof createFixture>) {
    mkdirSync(inTmp(f.tmp, "brain-worker-scratch"));
    writeFileSync(inTmp(f.tmp, "brain-worker-scratch/ids.md"), `Thread ${THREAD} has the plan.\n`);
    writeFileSync(inTmp(f.tmp, "brain-worker-scratch/report.pdf"), "Odysseus: the voyage report.");
  }
  /** The seeded turn temp, and a gate that refuses the thread's id. */
  function gated(
    f: ReturnType<typeof createFixture>,
    extra: Partial<TurnTempPromoterOptions> = {},
  ) {
    seed(f);
    const seen: { source: string; destination: string; content: string }[] = [];
    const p = promoter(f, {
      gate: {
        reason: "google_note_rule",
        async check(file) {
          const content = file.content.toString("utf8");
          seen.push({ source: file.source, destination: file.destination, content });
          return !content.includes(THREAD);
        },
      },
      ...extra,
    });
    return { p, seen };
  }
  const outcome = (records: readonly { kind: string; source: string; reason?: string }[]) =>
    records.map((r) => [r.source.split("/").pop(), r.kind === "promotion" ? "promoted" : r.reason]);

  test("a file the gate refuses stays in turn temp, refused as its reason; the other is copied", () =>
    withFixture(async (f) => {
      const { p, seen } = gated(f);
      await p.check(ANSWER);
      expect(p.rewrite(ANSWER), "PROMOTION_GATE_KEEPS_REFUSED_LINK").toBe(
        `[ids](/tmp/brain-worker-scratch/ids.md) [voyage](.brain/scratch/turns/${TURN}/report.pdf)`,
      );
      expect(outcome(p.records), "PROMOTION_GATE_REFUSES_ONLY_THAT_FILE").toEqual([
        ["ids.md", "google_note_rule"],
        ["report.pdf", "promoted"],
      ]);
      expect(p.records[0], "PROMOTION_GATE_REFUSAL_SHAPE").toEqual({
        kind: "promotion_refused",
        source: "/tmp/brain-worker-scratch/ids.md",
        originalLink: "/tmp/brain-worker-scratch/ids.md",
        reason: "google_note_rule",
        bytes: 38,
        limitBytes: null,
      });
      expect(tree(promotedDir(f.brain)), "PROMOTION_GATE_NOTHING_REFUSED_WRITTEN").toEqual([
        "report.pdf",
      ]);
      // Each file is shown once, with its bytes and the destination it would take.
      expect(seen, "PROMOTION_GATE_SEES_BYTES_AND_DESTINATION").toEqual([
        {
          source: "/tmp/brain-worker-scratch/ids.md",
          destination: `.brain/scratch/turns/${TURN}/ids.md`,
          content: `Thread ${THREAD} has the plan.\n`,
        },
        {
          source: "/tmp/brain-worker-scratch/report.pdf",
          destination: `.brain/scratch/turns/${TURN}/report.pdf`,
          content: "Odysseus: the voyage report.",
        },
      ]);
      await p.check(ANSWER);
      expect(seen, "PROMOTION_GATE_ASKS_ONCE").toHaveLength(2);
    }));

  test("a fetched session export is refused unread, by every name it has, and its neighbour is copied (#2778)", () =>
    withFixture(async (f) => {
      const { p, seen } = gated(f);
      mkdirSync(join(f.tmp, "brain-exports"));
      const copy = "session-export-11111111-9dd4c1aa.jsonl";
      writeFileSync(join(f.tmp, "brain-exports", copy), "{}\n");
      const answer = `[record](/tmp/brain-exports/${copy}) [again](/tmp/brain-worker-scratch/../brain-exports/${copy}) [voyage](/tmp/brain-worker-scratch/report.pdf)`;
      await p.check(answer);
      const rewritten = p.rewrite(answer);
      expect(rewritten, "EXPORT_COPY_LINK_KEPT").toContain(`[record](/tmp/brain-exports/${copy})`);
      expect(tree(promotedDir(f.brain)), "EXPORT_COPY_NEVER_PROMOTED").toEqual(["report.pdf"]);
      expect(
        seen.map(({ source }) => source),
        "EXPORT_COPY_NEVER_SHOWN_TO_THE_GATE",
      ).toEqual(["/tmp/brain-worker-scratch/report.pdf"]);
      expect(p.records[0], "EXPORT_COPY_REFUSAL_NAMED").toMatchObject({
        kind: "promotion_refused",
        // tmp-path: the worker's name for the copy; nothing is created there
        source: `/tmp/brain-exports/${copy}`,
        reason: "export_copy",
      });
    }));

  test("a gate that fails refuses that file only", () =>
    withFixture(async (f) => {
      seed(f);
      const failing = promoter(f, {
        gate: {
          reason: "google_note_rule",
          async check(file) {
            if (file.source.endsWith("ids.md")) throw new Error("the record could not be read");
            return true;
          },
        },
      });
      await failing.check(ANSWER);
      failing.rewrite(ANSWER);
      expect(outcome(failing.records), "PROMOTION_GATE_ERROR_REFUSES").toEqual([
        ["ids.md", "google_note_rule"],
        ["report.pdf", "promoted"],
      ]);
      expect(tree(promotedDir(f.brain))).toEqual(["report.pdf"]);
    }));

  test("with a gate, a file it was never asked about is not copied", () =>
    withFixture((f) => {
      const { p, seen } = gated(f);
      expect(p.rewrite(ANSWER), "PROMOTION_GATE_UNCHECKED_KEEPS_LINKS").toBe(ANSWER);
      expect(outcome(p.records), "PROMOTION_GATE_UNCHECKED_REFUSED").toEqual([
        ["ids.md", "google_note_rule"],
        ["report.pdf", "google_note_rule"],
      ]);
      expect(seen).toEqual([]);
      expect(tree(promotedDir(f.brain))).toEqual([]);
    }));

  test("a file whose bytes changed after the gate cleared them is not copied, and no partial copy stays", () =>
    withFixture(async (f) => {
      const source = inTmp(f.tmp, "brain-worker-scratch/report.pdf");
      const { p } = gated(f, {
        beforeCopy: (path) => {
          if (path.endsWith("report.pdf")) writeFileSync(source, `Thread ${THREAD}: the voyage.`);
        },
      });
      await p.check(ANSWER);
      p.rewrite(ANSWER);
      expect(outcome(p.records), "PROMOTION_GATE_BINDS_BYTES").toEqual([
        ["ids.md", "google_note_rule"],
        ["report.pdf", "google_note_rule"],
      ]);
      expect(tree(promotedDir(f.brain)), "PROMOTION_GATE_NO_PARTIAL_COPY").toEqual([]);
    }));

  test("a file past a byte bound is refused by that bound, not put to the gate", () =>
    withFixture(async (f) => {
      const { p, seen } = gated(f, { limits: { fileBytes: 32 } });
      await p.check(ANSWER);
      p.rewrite(ANSWER);
      expect(
        p.records.map((r) => (r.kind === "promotion" ? "promoted" : [r.reason, r.limitBytes])),
        "PROMOTION_GATE_BOUNDS_FIRST",
      ).toEqual([["file_too_large", 32], "promoted"]);
      expect(seen.map((file) => file.source.split("/").pop())).toEqual(["report.pdf"]);
    }));

  // #6064 item 3: the gate is shown a file whole or not at all, never a prefix of it.
  describe("the gate's cap on what it is shown (#6064)", () => {
    /** A gate that reads at most 32 bytes: ids.md (38) is above it, report.pdf (28) below. */
    function capped(
      f: ReturnType<typeof createFixture>,
      unread?: (file: { source: string; destination: string }) => Promise<boolean>,
      maxBytes = 32,
      extra: Partial<TurnTempPromoterOptions> = {},
    ) {
      seed(f);
      const seen: string[] = [];
      const asked: { source: string; destination: string }[] = [];
      const p = promoter(f, {
        ...extra,
        gate: {
          reason: "google_note_rule",
          maxBytes,
          async check(file) {
            seen.push(`${file.source.split("/").pop()}:${file.content.length}`);
            return !file.content.toString("utf8").includes(THREAD);
          },
          ...(unread
            ? {
                async checkUnread(file: { source: string; destination: string }) {
                  asked.push({ source: file.source, destination: file.destination });
                  return unread(file);
                },
              }
            : {}),
        },
      });
      return { p, seen, asked };
    }

    test("a file above the cap is never shown, and is refused as the gate's reason when nothing clears it unread", () =>
      withFixture(async (f) => {
        const { p, seen } = capped(f);
        await p.check(ANSWER);
        p.rewrite(ANSWER);
        expect(seen, "PROMOTION_GATE_CAP_SHOWS_ONLY_WHOLE_FILES").toEqual(["report.pdf:28"]);
        expect(outcome(p.records), "PROMOTION_GATE_CAP_REFUSES_ABOVE").toEqual([
          ["ids.md", "google_note_rule"],
          ["report.pdf", "promoted"],
        ]);
        expect(tree(promotedDir(f.brain)), "PROMOTION_GATE_CAP_ONLY_CLEARED_COPIED").toEqual([
          "report.pdf",
        ]);
      }));

    test("a file above the cap is copied whole when the gate clears it unread, and refused when it does not", () =>
      withFixture(async (f) => {
        const cleared = capped(f, async () => true);
        await cleared.p.check(ANSWER);
        cleared.p.rewrite(ANSWER);
        expect(cleared.seen, "PROMOTION_GATE_UNREAD_NOT_SHOWN").toEqual(["report.pdf:28"]);
        expect(cleared.asked, "PROMOTION_GATE_UNREAD_ASKED").toEqual([
          {
            source: "/tmp/brain-worker-scratch/ids.md",
            destination: `.brain/scratch/turns/${TURN}/ids.md`,
          },
        ]);
        expect(outcome(cleared.p.records), "PROMOTION_GATE_UNREAD_CLEARED_COPIED").toEqual([
          ["ids.md", "promoted"],
          ["report.pdf", "promoted"],
        ]);
        expect(
          readFileSync(join(promotedDir(f.brain), "ids.md"), "utf8"),
          "PROMOTION_GATE_UNREAD_COPY_WHOLE",
        ).toBe(`Thread ${THREAD} has the plan.\n`);
      }));

    test("an unread clearance that refuses or fails keeps the file in turn temp", () =>
      withFixture(async (f) => {
        for (const [kind, unread] of [
          ["refuses", async () => false],
          [
            "fails",
            async () => {
              throw new Error("the record could not be read");
            },
          ],
        ] as const) {
          rmSync(f.tmp, { recursive: true, force: true });
          mkdirSync(f.tmp);
          rmSync(promotedDir(f.brain), { recursive: true, force: true });
          const { p } = capped(f, unread);
          await p.check(ANSWER);
          p.rewrite(ANSWER);
          expect(outcome(p.records), `PROMOTION_GATE_UNREAD_REFUSED ${kind}`).toEqual([
            ["ids.md", "google_note_rule"],
            ["report.pdf", "promoted"],
          ]);
        }
      }));

    // #6077 item 3: a file cleared unread is copied only as it was when the gate was asked about it.
    test("a file cleared unread whose bytes change after the gate was asked is not copied, and no partial copy stays", () =>
      withFixture(async (f) => {
        const source = inTmp(f.tmp, "brain-worker-scratch/ids.md");
        // As long as the original: only the bytes, not the size, tell them apart.
        const changed = `Thread ${THREAD} has the PLAN.\n`;
        expect(changed.length, "PROMOTION_GATE_UNREAD_CHANGE_SAME_SIZE").toBe(38);
        const { p } = capped(f, async () => true, 32, {
          beforeCopy: (path) => {
            if (path.endsWith("ids.md")) writeFileSync(source, changed);
          },
        });
        await p.check(ANSWER);
        p.rewrite(ANSWER);
        expect(outcome(p.records), "PROMOTION_GATE_UNREAD_BINDS_BYTES").toEqual([
          ["ids.md", "google_note_rule"],
          ["report.pdf", "promoted"],
        ]);
        expect(tree(promotedDir(f.brain)), "PROMOTION_GATE_UNREAD_NO_PARTIAL_COPY").toEqual([
          "report.pdf",
        ]);
      }));

    test("a file cleared unread is bound to its bytes from before the gate is asked", () =>
      withFixture(async (f) => {
        const source = inTmp(f.tmp, "brain-worker-scratch/ids.md");
        // A writer that changes the file while the gate is deciding: what it cleared is the file before it.
        const { p } = capped(f, async () => {
          writeFileSync(source, `Thread ${THREAD} has the PLAN.\n`);
          return true;
        });
        await p.check(ANSWER);
        p.rewrite(ANSWER);
        expect(outcome(p.records), "PROMOTION_GATE_UNREAD_BOUND_BEFORE_ASKING").toEqual([
          ["ids.md", "google_note_rule"],
          ["report.pdf", "promoted"],
        ]);
      }));

    test("a file at the cap is judged whole", () =>
      withFixture(async (f) => {
        const { p, seen, asked } = capped(f, async () => true, 38);
        await p.check(ANSWER);
        p.rewrite(ANSWER);
        expect(seen, "PROMOTION_GATE_AT_CAP_SHOWN_WHOLE").toEqual(["ids.md:38", "report.pdf:28"]);
        expect(asked, "PROMOTION_GATE_AT_CAP_NOT_UNREAD").toEqual([]);
        expect(outcome(p.records), "PROMOTION_GATE_AT_CAP_JUDGED").toEqual([
          ["ids.md", "google_note_rule"],
          ["report.pdf", "promoted"],
        ]);
      }));
  });

  // #6106: a read for the gate that stops short of a whole file read those bytes all the same. They count against
  // the turn's read bound, and no read goes past what that bound has left.
  describe("a read for the gate that stops short is charged to the turn's read bound (#6106)", () => {
    const LINKS =
      "[raft](/tmp/brain-worker-scratch/raft.md) [chart](/tmp/brain-worker-scratch/chart.md) " +
      "[list](/tmp/brain-worker-scratch/list.md)";
    /** Within the 64-byte file bound until its first part is read for the gate; then it grows past it. */
    const RAFT = "Odysseus lashes the raft at first light\n";
    /** Exactly what the 100-byte turn bound leaves once the raft's 64 bytes are charged. */
    const CHART = "The chart puts Calypso to the west.\n";
    /** Room for it is left only if the raft's bytes are not charged. */
    const LIST = "Ithaca lies east.\n";
    const cases = [
      {
        name: "a file shown whole",
        cap: undefined,
        clearsUnread: false,
        shown: ["chart.md:36"],
        unread: [],
      },
      // Above the 32-byte cap, the raft and the chart are only digested, then cleared unread.
      {
        name: "a file cleared unread",
        cap: 32,
        clearsUnread: true,
        shown: [],
        unread: ["chart.md"],
      },
    ] as const;
    for (const c of cases)
      test(`${c.name}: a file that grows past the file bound while it is read is charged the bytes read, and a later file that fits only without them is refused`, () =>
        withFixture(async (f) => {
          expect(
            [RAFT.length, CHART.length, LIST.length],
            `PROMOTION_SHORT_READ_SIZES ${c.name}`,
          ).toEqual([40, 36, 18]);
          mkdirSync(inTmp(f.tmp, "brain-worker-scratch"));
          const raft = inTmp(f.tmp, "brain-worker-scratch/raft.md");
          writeFileSync(raft, RAFT);
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/chart.md"), CHART);
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/list.md"), LIST);
          let grown = false;
          const shown: string[] = [],
            unread: string[] = [];
          const p = promoter(f, {
            limits: { fileBytes: 64, turnBytes: 100 },
            duringCheck: (source) => {
              if (grown || !source.endsWith("/raft.md")) return;
              grown = true;
              appendFileSync(raft, "y".repeat(64));
            },
            gate: {
              reason: "google_note_rule",
              ...(c.cap === undefined ? {} : { maxBytes: c.cap }),
              async check(file) {
                shown.push(`${file.source.split("/").pop()}:${file.content.length}`);
                return true;
              },
              ...(c.clearsUnread
                ? {
                    async checkUnread(file: { source: string }) {
                      unread.push(file.source.split("/").pop()!);
                      return true;
                    },
                  }
                : {}),
            },
          });
          await p.check(LINKS);
          p.rewrite(LINKS);
          expect(grown, `PROMOTION_SHORT_READ_GREW_WHILE_READ ${c.name}`).toBe(true);
          expect(outcome(p.records), `PROMOTION_SHORT_READ_CHARGED ${c.name}`).toEqual([
            ["raft.md", "file_too_large"],
            ["chart.md", "promoted"],
            ["list.md", "google_note_rule"],
          ]);
          expect([shown, unread], `PROMOTION_SHORT_READ_GATE_ASKED ${c.name}`).toEqual([
            [...c.shown],
            [...c.unread],
          ]);
          expect(tree(promotedDir(f.brain)), `PROMOTION_SHORT_READ_COPIED ${c.name}`).toEqual([
            "chart.md",
          ]);
        }));
  });

  // #6114: the bytes a read for the gate took are charged even when it fails after reading them: in the retained
  // root's reader, or once the whole file is read, while its bytes are assembled or digested.
  describe("a read for the gate that fails after reading is charged to the turn's read bound (#6114)", () => {
    const LINKS =
      "[raft](/tmp/brain-worker-scratch/raft.md) [chart](/tmp/brain-worker-scratch/chart.md) " +
      "[list](/tmp/brain-worker-scratch/list.md)";
    /** Within the 64-byte file bound; the read that fails takes its first 50 bytes, or all of it. */
    const RAFT = "Odysseus lashes the raft at first light, and sails.\n".padEnd(60, "~");
    const CHART = "The chart puts Calypso to the west.\n";
    /** Room for it is left only if the raft's 50 bytes are not charged: 100 - 50 - 36 = 14 < 18 <= 100 - 36. */
    const LIST = "Ithaca lies east.\n";
    const cases = [
      {
        name: "a file shown whole",
        cap: undefined,
        clearsUnread: false,
        shown: ["chart.md:36"],
        unread: [],
        // The retained raft's reads for the gate: its part at 0, then the one that fails.
        retainedReads: ["raft.md@0", "raft.md@50"],
      },
      // Above the 32-byte cap, every file is only digested, then cleared unread.
      {
        name: "a file cleared unread",
        cap: 32,
        clearsUnread: true,
        shown: [],
        unread: ["chart.md"],
        // Refused whole above the cap, before any part; then digested: its part at 0, then the one that fails.
        retainedReads: ["raft.md@0", "raft.md@0", "raft.md@50"],
      },
    ] as const;

    function gate(c: (typeof cases)[number], shown: string[], unread: string[]) {
      return {
        reason: "google_note_rule" as const,
        ...(c.cap === undefined ? {} : { maxBytes: c.cap }),
        async check(file: { source: string; content: Buffer }) {
          shown.push(`${file.source.split("/").pop()}:${file.content.length}`);
          return true;
        },
        ...(c.clearsUnread
          ? {
              async checkUnread(file: { source: string }) {
                unread.push(file.source.split("/").pop()!);
                return true;
              },
            }
          : {}),
      };
    }

    for (const c of cases)
      test(`${c.name}: a retained-root read that fails after its first part is charged that part, and a later file that fits only without it is refused`, () =>
        withFixture(async (f) => {
          expect(
            [RAFT.length, CHART.length, LIST.length],
            `PROMOTION_RETAINED_SIZES ${c.name}`,
          ).toEqual([60, 36, 18]);
          // The raft is gone from turn temp; only the retained root's reader still holds it. It hands back its
          // first 50 bytes, then fails, as a broker that goes away mid-file does.
          mkdirSync(inTmp(f.tmp, "brain-worker-scratch"));
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/chart.md"), CHART);
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/list.md"), LIST);
          const requests: string[] = [];
          const reader = registerIdentityReadRoot(
            f.tmp,
            "temp",
            1024,
            <T extends object>(_operation: string, input?: object): T => {
              const { path, maxBytes, offset, chunkBytes } = input as {
                path: string;
                maxBytes: number;
                offset: number;
                chunkBytes: number;
              };
              requests.push(`${path.split("/").pop()}@${offset}`);
              if (path !== "brain-worker-scratch/raft.md") throw new Error("not retained");
              if (RAFT.length > maxBytes) throw new Error("exceeds bound");
              if (offset > 0) throw new Error("broker closed");
              const part = Buffer.from(RAFT).subarray(0, Math.min(chunkBytes, 50));
              return { data: part.toString("base64"), size: RAFT.length } as T;
            },
            async () => {
              throw new Error("unused");
            },
          );
          f.onCleanup(() => {
            reader.close();
            reader.confirmCleanup();
          });
          const shown: string[] = [],
            unread: string[] = [];
          const p = promoter(f, {
            limits: { fileBytes: 64, turnBytes: 100 },
            gate: gate(c, shown, unread),
          });
          await p.check(LINKS);
          // The raft's 50-byte part was read for the gate before the reader failed.
          expect(requests, `PROMOTION_RETAINED_READ_PART ${c.name}`).toEqual([...c.retainedReads]);
          p.rewrite(LINKS);
          expect(outcome(p.records), `PROMOTION_RETAINED_CHARGED ${c.name}`).toEqual([
            ["raft.md", "io_error"],
            ["chart.md", "promoted"],
            ["list.md", "google_note_rule"],
          ]);
          expect([shown, unread], `PROMOTION_RETAINED_GATE_ASKED ${c.name}`).toEqual([
            [...c.shown],
            [...c.unread],
          ]);
          expect(tree(promotedDir(f.brain)), `PROMOTION_RETAINED_COPIED ${c.name}`).toEqual([
            "chart.md",
          ]);
        }));

    for (const c of cases)
      test(`${c.name}: a read that fails after reading the whole file is charged it, and a later file that fits only without it is refused`, () =>
        withFixture(async (f) => {
          mkdirSync(inTmp(f.tmp, "brain-worker-scratch"));
          // 50 bytes, so a whole read of it is charged exactly what the 60-byte raft above was charged.
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/raft.md"), RAFT.slice(0, 50));
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/chart.md"), CHART);
          writeFileSync(inTmp(f.tmp, "brain-worker-scratch/list.md"), LIST);
          const failed: string[] = [];
          const shown: string[] = [],
            unread: string[] = [];
          const p = promoter(f, {
            limits: { fileBytes: 64, turnBytes: 100 },
            // As exhausted memory would, once the raft is read in full.
            afterCheckRead: (source) => {
              if (!source.endsWith("/raft.md")) return;
              failed.push("raft.md");
              throw new Error("out of memory");
            },
            gate: gate(c, shown, unread),
          });
          await p.check(LINKS);
          p.rewrite(LINKS);
          expect(failed, `PROMOTION_AFTER_READ_FAILED ${c.name}`).toEqual(["raft.md"]);
          expect(outcome(p.records), `PROMOTION_AFTER_READ_CHARGED ${c.name}`).toEqual([
            ["raft.md", "google_note_rule"],
            ["chart.md", "promoted"],
            ["list.md", "google_note_rule"],
          ]);
          expect([shown, unread], `PROMOTION_AFTER_READ_GATE_ASKED ${c.name}`).toEqual([
            [...c.shown],
            [...c.unread],
          ]);
          expect(tree(promotedDir(f.brain)), `PROMOTION_AFTER_READ_COPIED ${c.name}`).toEqual([
            "chart.md",
          ]);
        }));
  });
});

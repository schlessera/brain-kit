/** Frozen pre-change CLI fields: additions must not extend an existing enum. */
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import * as fs from "node:fs";
import { makeTempBrain, cleanup, runCli } from "./cli-harness";
import { runStoragePack } from "../src/cli/commands/storage.js";

const previousPack = z.looseObject({
  schema_version: z.literal(1),
  action: z.literal("pack"),
  state: z.enum(["complete", "refused", "partial"]),
  packed: z.number().nullable(),
  reason: z.enum(["no_space", "not_a_git_worktree", "git_maintenance_unavailable"]).nullable(),
  headroom: z
    .looseObject({
      availableBytes: z.number().nullable(),
      requiredBytes: z.null(),
      reason: z.string(),
    })
    .nullable(),
});
const previousMaintain = z.array(
  z.looseObject({
    step: z.enum(["registry", "index", "vectors", "audit", "stats", "tags", "git", "scratch"]),
    result: z.string(),
    trends: z.unknown().optional(),
  }),
);

test("the previous CLI schema parses packing additions and named preflight skips", async () => {
  const root = makeTempBrain();
  try {
    const init = Bun.spawnSync(["git", "-C", root, "init", "-q"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(init.exitCode).toBe(0);
    const actual = await runCli(root, ["storage", "pack", "--json"]);
    expect(
      previousPack.safeParse(JSON.parse(actual.stdout)).success,
      "PREVIOUS_PACK_SCHEMA_ACCEPTS_ADDITIONS",
    ).toBe(true);
    const observed = fs.statfsSync(root, { bigint: true });
    for (const available of [0n, 1n, null]) {
      let printed = "";
      const capacity = spyOn(fs, "statfsSync").mockImplementation((() => {
        if (available === null) throw Error("capacity unknown");
        return { ...observed, bavail: available, bsize: 4096n };
      }) as unknown as typeof fs.statfsSync);
      const output = spyOn(console, "log").mockImplementation((value) => {
        printed = String(value);
      });
      let code = -1;
      try {
        code = runStoragePack(["pack", "--json"], root, true);
      } finally {
        output.mockRestore();
        capacity.mockRestore();
      }
      const result = JSON.parse(printed);
      expect(code).toBe(2);
      expect(result.skipReason).toBe("packing_headroom");
      expect(
        previousPack.safeParse(result).success,
        "PREVIOUS_PACK_SCHEMA_ACCEPTS_PREFLIGHT_SKIP",
      ).toBe(true);
      expect(
        previousPack.safeParse({ ...result, reason: "packing_headroom" }).success,
        "PREVIOUS_PACK_ENUM_NEGATIVE_CONTROL",
      ).toBe(false);
    }
    const maintained = await runCli(root, ["maintain", "--json"]);
    expect(
      previousMaintain.safeParse(JSON.parse(maintained.stdout)).success,
      "PREVIOUS_MAINTAIN_SCHEMA_ACCEPTS_RESULTS",
    ).toBe(true);
  } finally {
    cleanup(root);
  }
});

test("packing uses the single headroom measurement it reports", () => {
  const root = makeTempBrain();
  let output: ReturnType<typeof spyOn> | undefined, capacity: ReturnType<typeof spyOn> | undefined;
  try {
    expect(Bun.spawnSync(["git", "-C", root, "init", "-q"]).exitCode).toBe(0);
    const actual = fs.statfsSync(root, { bigint: true });
    let reads = 0,
      printed = "";
    capacity = spyOn(fs, "statfsSync").mockImplementation((() => {
      reads++;
      return reads === 1 ? actual : { ...actual, bavail: 0n };
    }) as unknown as typeof fs.statfsSync);
    output = spyOn(console, "log").mockImplementation((value) => {
      printed = String(value);
    });
    expect(runStoragePack(["pack", "--json"], root, true), "PACK_USES_REPORTED_HEADROOM").toBe(0);
    expect(reads, "PACK_PREFLIGHT_ENUMERATES_ONCE").toBe(1);
    expect(JSON.parse(printed)).toMatchObject({
      state: "complete",
      headroom: { availableBytes: Number(actual.bavail * actual.bsize) },
    });
  } finally {
    output?.mockRestore();
    capacity?.mockRestore();
    cleanup(root);
  }
});

test("packing capacity is measured at the actual object store, including relocated objects", async () => {
  const { gitPackingHeadroom } = await import("../src/lib/git-storage.js");
  const { join } = await import("node:path");
  const root = makeTempBrain();
  try {
    expect(Bun.spawnSync(["git", "-C", root, "init", "-q"]).exitCode).toBe(0);
    const objects = join(root, ".git/objects"),
      relocated = join(root, "island-objects");
    fs.renameSync(objects, relocated);
    fs.symlinkSync(relocated, objects);
    const actual = fs.statfsSync(objects, { bigint: true }),
      paths: string[] = [];
    const stat = spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike) => {
      paths.push(String(path));
      return { ...actual, bavail: 123n, bsize: 4096n };
    }) as typeof fs.statfsSync);
    try {
      expect(gitPackingHeadroom(root).availableBytes).toBe(123 * 4096);
      expect(stat).toHaveBeenCalledTimes(1);
      expect(
        paths.map((path) => fs.realpathSync(path)),
        "PACKING_CAPACITY_USES_OBJECT_FILESYSTEM",
      ).toEqual([fs.realpathSync(objects)]);
    } finally {
      stat.mockRestore();
    }
  } finally {
    cleanup(root);
  }
});

for (const [name, available, skips] of [
  ["no space", 0n, true],
  ["space for refs only", 5000n, false],
  ["no known capacity", null, true],
] as const)
  test(`a separate common directory with ${name} ${skips ? "skips packing before Git starts" : "lets packing run"} (#4412)`, async () => {
    const { gitPackingHeadroom, packRepository, GitPackingSkipped } =
      await import("../src/lib/git-storage.js");
    const root = makeTempBrain(),
      spies: { mockRestore(): void }[] = [];
    try {
      expect(Bun.spawnSync(["git", "-C", root, "init", "-q"]).exitCode).toBe(0);
      const common = fs.realpathSync(join(root, ".git")),
        separate = (path: fs.PathLike) => fs.realpathSync(path) === common;
      const stat = fs.statSync,
        capacity = fs.statfsSync(root, { bigint: true });
      // One filesystem holds the objects, another the rest of the Git directory.
      spies.push(
        spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: never) => {
          const info = stat(path, options)!;
          return separate(path) ? Object.assign(info, { dev: -1 }) : info;
        }) as typeof fs.statSync),
        spyOn(fs, "statfsSync").mockImplementation(((path: fs.PathLike) => {
          if (!separate(path)) return { ...capacity, bavail: 9_000n, bsize: 4096n };
          if (available === null) throw new Error("statfs refused");
          return { ...capacity, bavail: available, bsize: 4096n };
        }) as unknown as typeof fs.statfsSync),
      );
      const headroom = gitPackingHeadroom(root);
      expect(headroom.availableBytes, "THE_TIGHTER_FILESYSTEM_IS_REPORTED").toBe(
        available === null ? null : skips ? 0 : 9_000 * 4096,
      );
      const spawn = spyOn(Bun, "spawnSync");
      spies.push(spawn);
      if (!skips) {
        packRepository(root, headroom);
        return;
      }
      expect(() => packRepository(root, headroom), "PACKING_HEADROOM_SKIP").toThrow(
        GitPackingSkipped,
      );
      expect(() => packRepository(root, headroom)).toThrow("packing_headroom");
      expect(spawn, "GIT_IS_NOT_STARTED").not.toHaveBeenCalled();
    } finally {
      for (const spy of spies.reverse()) spy.mockRestore();
      cleanup(root);
    }
  });

test("an object store whose path ends in a space is measured, packed and cleaned (#4412)", async () => {
  const { gitPackingHeadroom, packRepository } = await import("../src/lib/git-storage.js");
  const root = makeTempBrain(),
    before = process.env.GIT_OBJECT_DIRECTORY,
    allowance = process.env.BRAIN_WORKER_OUTPUT_ALLOWANCE;
  const run = (...args: string[]) => {
    const out = Bun.spawnSync(["git", "-C", root, ...args], { stdin: Buffer.from("Ithaca") });
    expect(out.exitCode, out.stderr.toString()).toBe(0);
    return out.stdout.toString();
  };
  try {
    run("init", "-q");
    const objects = join(root, "island ");
    fs.renameSync(join(root, ".git/objects"), objects);
    process.env.GIT_OBJECT_DIRECTORY = objects;
    run("hash-object", "-w", "--stdin");
    expect(gitPackingHeadroom(root).availableBytes, "AN_UNTRIMMED_PATH_IS_MEASURED").toBeNumber();
    expect(packRepository(root)).toEqual({ packed: 1 });
    expect(fs.readdirSync(join(objects, "pack")).some((name) => name.endsWith(".pack"))).toBe(true);
    // A failed run in its own output stage removes the temporaries it left there.
    process.env.BRAIN_WORKER_OUTPUT_ALLOWANCE = JSON.stringify({
      bytes: 64 * 1024 ** 2,
      setting: "ODYSSEUS_STAGE_BYTES",
    });
    const spawn = Bun.spawnSync,
      failing = spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options: never) => {
        if (!command.includes("maintenance")) return spawn(command, options);
        fs.writeFileSync(join(objects, "pack", "tmp_pack_Troy"), "partial");
        return { exitCode: 128, stdout: Buffer.from(""), stderr: Buffer.from("Out of diskspace") };
      }) as unknown as typeof Bun.spawnSync);
    try {
      expect(() => packRepository(root)).toThrow("Out of diskspace");
    } finally {
      failing.mockRestore();
    }
    expect(
      fs.readdirSync(join(objects, "pack")).filter((name) => name.startsWith("tmp_")),
      "LEFTOVERS_ARE_LISTED_AT_THE_UNTRIMMED_PATH",
    ).toEqual([]);
  } finally {
    for (const [name, value] of [
      ["GIT_OBJECT_DIRECTORY", before],
      ["BRAIN_WORKER_OUTPUT_ALLOWANCE", allowance],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    cleanup(root);
  }
});

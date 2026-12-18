import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git-fixture";

test("host metadata mode never executes Git or repository configuration", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-storage-host-")),
    brain = join(root, "brain"),
    bin = join(root, "bin"),
    marker = join(root, "git-executed");
  mkdirSync(brain);
  mkdirSync(bin);
  mkdirSync(join(brain, ".git"));
  mkdirSync(join(brain, ".git", "objects"));
  writeFileSync(join(brain, "brain.config.ts"), 'throw Error("REPOSITORY_CONFIG_EXECUTED");');
  writeFileSync(join(brain, ".git", "config"), "[include]\npath = /unapproved-host-config\n");
  writeFileSync(
    join(bin, "git"),
    `#!${process.execPath}\nawait Bun.write(${JSON.stringify(marker)},"Git executed");process.exit(1);\n`,
  );
  chmodSync(join(bin, "git"), 0o700);
  const source = `import {readStorageInventory} from ${JSON.stringify(import.meta.resolve("../src/storage.ts"))};console.log(JSON.stringify(await readStorageInventory({brainPath:${JSON.stringify(brain)}})));`;
  try {
    const child = Bun.spawn(
      [process.execPath, "--config=/dev/null", "--no-env-file", "-e", source],
      { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(code, err).toBe(0);
    expect(existsSync(marker), "STORAGE_HOST_NEVER_RUNS_GIT").toBe(false);
    expect(JSON.parse(out).status).toBe("complete");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("public host reader resolves approved worktree markers and refuses redirected administrative files", async () => {
  const { readStorageInventory } = await import("../src/storage");
  const { symlinkSync, unlinkSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "odysseus-storage-host-")),
    repo = join(root, "repo"),
    worktree = join(root, "voyage"),
    alternate = join(root, "alternate");
  mkdirSync(repo);
  mkdirSync(alternate);
  try {
    git(repo, "init");
    git(alternate, "init", "--bare");
    writeFileSync(join(repo, "Ithaca.md"), "Odysseus returns to Ithaca.\n");
    git(repo, "add", ".");
    git(
      repo,
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "commit",
      "-m",
      "Ithaca",
    );
    git(repo, "worktree", "add", "-b", "voyage", worktree);
    writeFileSync(
      join(repo, ".git", "objects", "info", "alternates"),
      join(alternate, "objects") + "\n",
    );
    expect(
      (await readStorageInventory({ brainPath: worktree })).errors,
      "STORAGE_HOST_APPROVED_ROOTS_ONLY",
    ).toContainEqual({ path: "git", reason: "external-git-root-not-approved" });
    const result = await readStorageInventory({ brainPath: worktree, gitRoots: [repo, alternate] });
    expect(result.status, JSON.stringify(result.errors)).toBe("complete");
    expect(result.roots.map((value) => value.path)).toContain(join(alternate, "objects"));
    const common = join(repo, ".git", "worktrees", "voyage", "commondir"),
      outside = join(root, "outside-marker");
    unlinkSync(common);
    writeFileSync(outside, "../..\n");
    symlinkSync(outside, common);
    expect(
      (await readStorageInventory({ brainPath: worktree, gitRoots: [repo, alternate] })).errors,
      "STORAGE_HOST_MARKER_REDIRECT_REFUSED",
    ).toContainEqual({ path: "git", reason: "git-metadata-unsupported" });
    unlinkSync(common);
    writeFileSync(common, "../../redirect\n");
    symlinkSync(join(repo, ".git"), join(repo, ".git", "redirect"));
    expect(
      (await readStorageInventory({ brainPath: worktree, gitRoots: [repo, alternate] })).status,
      "STORAGE_HOST_DIRECTORY_REDIRECT_REFUSED",
    ).toBe("partial");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The metadata reader refuses an unapproved root in three places: the `.git`
// location marker, the `commondir` marker and the per-store loop that also sees
// alternates. Each case below reaches exactly one of them, so removing that
// check alone turns its case red (#3862). Hand-made metadata is enough: this
// mode never runs Git.
describe("each unapproved-root check refuses on its own", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "odysseus-storage-approval-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const store = (path: string) => mkdirSync(join(path, "objects"), { recursive: true });
  const brainAt = (path: string, gitMarker?: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "Ithaca.md"), "Odysseus returns to Ithaca.\n");
    if (gitMarker !== undefined) writeFileSync(join(path, ".git"), `gitdir: ${gitMarker}\n`);
  };
  const read = async (brainPath: string, gitRoots: string[]) => {
    const { readStorageInventory } = await import("../src/storage");
    return readStorageInventory({ brainPath, gitRoots });
  };
  const refused = [{ path: "git", reason: "external-git-root-not-approved" }];

  test("an unapproved gitdir marker contributes nothing, even when its commondir is approved", async () => {
    const brainPath = join(root, "brain"),
      outside = join(root, "outside", "voyage"),
      approved = join(root, "store");
    store(approved);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "commondir"), `${approved}\n`);
    brainAt(brainPath, outside);
    const result = await read(brainPath, [approved]);
    expect(result.errors, "GITDIR_MARKER_REFUSED").toEqual(refused);
    expect(result.roots.map((value) => value.path)).toEqual([brainPath]);
    const control = await read(brainPath, [approved, join(root, "outside")]);
    expect(control.status, JSON.stringify(control.errors)).toBe("complete");
    expect(control.roots.map((value) => value.path)).toEqual([brainPath, outside, approved]);
  });

  test("an approved gitdir whose commondir points outside every approved root is refused whole", async () => {
    const brainPath = join(root, "brain"),
      approved = join(root, "store"),
      linked = join(approved, "worktrees", "voyage"),
      elsewhere = join(root, "elsewhere");
    store(elsewhere);
    mkdirSync(linked, { recursive: true });
    writeFileSync(join(linked, "commondir"), "../../../elsewhere\n");
    brainAt(brainPath, linked);
    const result = await read(brainPath, [approved]);
    expect(result.errors, "COMMONDIR_REFUSED").toEqual(refused);
    expect(result.roots.map((value) => value.path)).toEqual([brainPath]);
    const control = await read(brainPath, [approved, elsewhere]);
    expect(control.status, JSON.stringify(control.errors)).toBe("complete");
    expect(control.roots.map((value) => value.path)).toEqual([brainPath, elsewhere, linked]);
  });

  test("an alternate outside every approved root is refused while the approved store is read", async () => {
    const brainPath = join(root, "brain"),
      elsewhere = join(root, "elsewhere");
    store(elsewhere);
    brainAt(brainPath);
    mkdirSync(join(brainPath, ".git", "objects", "info"), { recursive: true });
    writeFileSync(
      join(brainPath, ".git", "objects", "info", "alternates"),
      `${join(elsewhere, "objects")}\n`,
    );
    const result = await read(brainPath, []);
    expect(result.errors, "ALTERNATE_REFUSED").toEqual(refused);
    expect(result.roots.map((value) => value.path)).toEqual([brainPath]);
    const control = await read(brainPath, [elsewhere]);
    expect(control.status, JSON.stringify(control.errors)).toBe("complete");
    expect(control.roots.map((value) => value.path)).toEqual([
      brainPath,
      join(elsewhere, "objects"),
    ]);
  });
});

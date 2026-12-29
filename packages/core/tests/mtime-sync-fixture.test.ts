/** The history the checkpoint tests share is built once. Each case must still
 * get a brain and a remote that nothing else can reach. */
import { afterEach, expect, test } from "bun:test";
import { lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { withoutSigningForEach } from "./git-fixture";
import {
  cli,
  file,
  other,
  revokedHistory,
  shareRevokedHistory,
  state,
  sync,
} from "./mtime-sync-fixture";
import { cleanupFixtures, FIELD_NOTE, git, write, type Brain } from "./sync-fixture";

withoutSigningForEach();
shareRevokedHistory();
afterEach(cleanupFixtures);

const LOCAL = "notes/raft.md";
const files = (brain: Brain) =>
  [brain.root, brain.base].flatMap((dir) =>
    (readdirSync(dir, { recursive: true }) as string[])
      .filter((path) => !path.startsWith("node_modules"))
      .map((path) => join(dir, path))
      .filter((path) => lstatSync(path).isFile()),
  );
const inodes = (brain: Brain) => files(brain).map((path) => statSync(path).ino);

test("each case has its own files, remote and paths", async () => {
  const [one, two] = [await revokedHistory(), await revokedHistory()];
  expect(files(one.brain).length).toBeGreaterThan(50);
  const taken = new Set(inodes(one.brain));
  expect(inodes(two.brain).filter((inode) => taken.has(inode))).toEqual([]);
  for (const { brain } of [one, two]) {
    expect(git(brain.root, "remote", "get-url", "origin")).toBe(brain.remote);
    // Nothing names a fixture directory but its own, the shared original included.
    const named = files(brain).flatMap(
      (path) => readFileSync(path, "latin1").match(/brain-(?:test|sync-run)-[A-Za-z0-9]{6}/g) ?? [],
    );
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect([brain.root, brain.base].join(" ")).toContain(name);
  }
});

test("a copy is as the sync left it: clean, pushed, indexed and with its times", async () => {
  const { brain, valid } = await revokedHistory();
  const { root, remote } = brain;
  // Plumbing, which trusts the index's own record of each file.
  expect(git(root, "diff-files", "--name-only")).toBe("");
  expect(git(root, "status", "--porcelain")).toBe("");
  for (const repository of [root, remote]) git(repository, "fsck", "--strict");
  expect(git(root, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "main"));
  expect(statSync(join(root, FIELD_NOTE)).mtime.toISOString()).toBe("2026-07-12T12:00:00.000Z");
  expect(readlinkSync(join(root, "node_modules"))).toEndWith("node_modules");
  expect(readFileSync(join(root, file), "utf8")).toBe(valid);
  expect(
    state(root)
      .operations.map((op) => op.kind)
      .sort(),
  ).toEqual(["accept", "revoke"]);
  expect(state(root).flagged).toContain(FIELD_NOTE);
});

test("what one case does reaches neither another case nor a later one", async () => {
  const one = await revokedHistory();
  const two = await revokedHistory();
  const main = git(two.brain.remote, "rev-parse", "main");
  await cli(one.brain.root, "accept-mtime", other);
  write(one.brain.root, LOCAL, "---\ntitle: Raft\ntype: note\n---\n\nRaft.\n");
  await sync(one.brain.root);
  expect(git(one.brain.remote, "rev-parse", "main")).not.toBe(main);
  expect(state(one.brain.root).operations).toHaveLength(3);
  for (const { brain, valid } of [two, await revokedHistory()]) {
    expect(git(brain.remote, "rev-parse", "main")).toBe(main);
    expect(git(brain.root, "status", "--porcelain")).toBe("");
    expect(state(brain.root).operations).toHaveLength(2);
    expect(readFileSync(join(brain.root, file), "utf8")).toBe(valid);
  }
});

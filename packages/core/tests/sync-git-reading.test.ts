/** A decision asks Git each question once, and the next one asks again. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { gitPath, gitPaths, oneReading, readGit, refExists } from "../src/lib/sync/git";
import { unusableHead } from "../src/lib/sync/mtime";
import { MTIME_FILE } from "../src/lib/mtime-checkpoint";
import { withoutSigningForEach } from "./git-fixture";
import { brainWithRemote, cleanupFixtures, envFor, git, judgeWith, write } from "./sync-fixture";
import { runSync } from "../src/lib/sync/run";

withoutSigningForEach();
afterEach(cleanupFixtures);

const head = (root: string) => readGit(root, ["rev-parse", "HEAD"]).stdout;
const commit = (root: string) => git(root, "commit", "-q", "--allow-empty", "-m", "Row on");

/** The Git commands `run` starts, as one line each. */
async function commands(run: () => unknown): Promise<string[]> {
  const spawned = spyOn(Bun, "spawnSync");
  try {
    await run();
    return (spawned.mock.calls as unknown as [string[]][]).map(([argv]) => argv.join(" "));
  } finally {
    spawned.mockRestore();
  }
}

test("one reading asks each question once, also in a nested one", async () => {
  const { root } = brainWithRemote();
  const asked = await commands(() =>
    oneReading(() => {
      const first = head(root);
      expect(oneReading(() => head(root))).toBe(first);
      expect(head(root)).toBe(first);
      expect(refExists(root, "HEAD")).toBe(true);
      expect(refExists(root, "refs/heads/none")).toBe(false);
      expect(refExists(root, "refs/heads/none")).toBe(false);
    }),
  );
  expect(asked).toHaveLength(3);
});

test("an answer is not kept for another reading, a read outside one, or after a failure", () => {
  const { root } = brainWithRemote();
  const seen = [oneReading(() => head(root))];
  commit(root);
  seen.push(oneReading(() => head(root)));
  commit(root);
  seen.push(head(root));
  commit(root);
  seen.push(head(root));
  expect(() =>
    oneReading(() => {
      seen.push(head(root));
      throw new Error("adrift");
    }),
  ).toThrow("adrift");
  commit(root);
  seen.push(head(root));
  // The read before the failure is of the same commit as the one before it.
  expect(new Set(seen).size).toBe(5);
  expect(seen.at(-1)).toBe(git(root, "rev-parse", "HEAD"));
});

test("an answer is kept apart by repository and by how it is read", () => {
  const [one, two] = [brainWithRemote().root, brainWithRemote().root];
  commit(two);
  oneReading(() => {
    expect(head(one)).toBe(git(one, "rev-parse", "HEAD"));
    expect(head(two)).toBe(git(two, "rev-parse", "HEAD"));
    expect(readGit(one, ["rev-parse", "HEAD"], { raw: true }).stdout).toBe(head(one) + "\n");
  });
});

test("the checkpoint is judged again once HEAD has moved", () => {
  const { root } = brainWithRemote();
  expect(unusableHead(root)).toBeNull();
  write(root, MTIME_FILE, "{mast\n");
  git(root, "add", MTIME_FILE);
  git(root, "commit", "-qm", "Merge by hand");
  expect(unusableHead(root)).toContain("Invalid or unsupported");
  git(root, "rm", "-q", MTIME_FILE);
  git(root, "commit", "-qm", "Take it out");
  expect(unusableHead(root)).toBeNull();
});

test("a sync with nothing to do reads the checkpoint of HEAD a few times, not once a question", async () => {
  const { root } = brainWithRemote();
  const env = await envFor(root, judgeWith(null));
  const asked = await commands(async () => {
    expect((await runSync(env)).status).toBe("complete");
  });
  // Where Git keeps an unfinished merge is one question each time it matters:
  // 27 when every file was looked up on its own.
  expect(asked.filter((line) => line.includes("--git-path")).length).toBeLessThanOrEqual(9);
  const reads = asked.filter((line) => line.includes("ls-tree HEAD -- " + MTIME_FILE));
  // One for each decision: 29 when every question asked Git again.
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.length).toBeLessThanOrEqual(12);
});

test("several names in the git directory are found by one command, as each is on its own", async () => {
  const { root, base } = brainWithRemote();
  const linked = join(base, "linked");
  git(root, "worktree", "add", "-q", "--detach", linked);
  const names = ["rebase-apply", "sequencer/todo", "SQUASH_MSG"];
  for (const place of [root, linked]) {
    let found: string[] = [];
    expect(await commands(() => (found = gitPaths(place, names)))).toHaveLength(1);
    expect(found).toEqual(names.map((name) => gitPath(place, name)));
    expect(found.every((path) => path.startsWith("/"))).toBe(true);
  }
  expect(gitPath(linked, "SQUASH_MSG")).toContain("/worktrees/linked/");
});

test("a git directory with a line break in its name is still found, and none is no path", () => {
  const { base } = brainWithRemote();
  const root = join(base, "mast\nand sail");
  mkdirSync(root);
  expect(gitPaths(root, ["SQUASH_MSG", "rebase-merge"])).toEqual(["", ""]);
  git(root, "init", "-q");
  expect(gitPaths(root, ["SQUASH_MSG", "rebase-merge"])).toEqual([
    join(root, ".git/SQUASH_MSG"),
    join(root, ".git/rebase-merge"),
  ]);
});

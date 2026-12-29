/** A decision asks Git each question once, and the next one asks again. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { oneReading, readGit, refExists } from "../src/lib/sync/git";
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
  const reads = asked.filter((line) => line.includes("ls-tree HEAD -- " + MTIME_FILE));
  // One for each decision: 29 when every question asked Git again.
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.length).toBeLessThanOrEqual(12);
});

/** Operations survive real histories: replays, retries, standalone verbs,
 * misleading refs and refused commits. Private paths never enter them. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runCliInProcess } from "./cli-in-process-runner";
import { withoutSigningForEach } from "./git-fixture";
import { cli, index, state, sync } from "./mtime-sync-fixture";
import { brainWithRemote, cleanupFixtures, FIELD_NOTE } from "./sync-fixture";

withoutSigningForEach();
afterEach(cleanupFixtures);

test("a view that hides the repository is indexed without a checkpoint warning", async () => {
  const { root } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  // What a provider-restricted turn sees: `.git` and `.brain-cache` are empty.
  for (const dir of [".git", ".brain-cache"]) {
    rmSync(join(root, dir), { recursive: true });
    mkdirSync(join(root, dir));
  }
  rmSync(join(root, ".brain-index"), { recursive: true });
  const result = await runCliInProcess(root, ["index", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).not.toContain("mechanical-edit");
  expect(state(root).operations).toEqual([]);
});

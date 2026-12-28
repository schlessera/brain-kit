/** What the owner configures in Git must not cost an acknowledgement. */
import { afterEach, expect, test } from "bun:test";
import { parseCheckpoint } from "../src/lib/mtime-checkpoint";
import type { MtimeOperation } from "../src/lib/mtime-operations";
import { withoutSigningForEach } from "./git-fixture";
import { cli, clone, file, index, other, revokedHistory, sync } from "./mtime-sync-fixture";
import {
  brainWithRemote,
  cleanupFixtures,
  commitAndPush,
  FIELD_NOTE,
  git,
  write,
} from "./sync-fixture";

withoutSigningForEach();
afterEach(cleanupFixtures);

const LOCAL = "notes/raft.md";
const PEER = "notes/oar.md";
const note = (title: string) =>
  `---\ntitle: ${title}\ntype: note\ncreated: 2026-01-10\nupdated: 2026-01-10\n---\n\n${title}.\n`;
const encode = (operations: MtimeOperation[]) => JSON.stringify({ version: 1, operations }) + "\n";
const remoteText = (remote: string) => git(remote, "show", "main:" + file);

// ---- Git configuration ----------------------------------------------------

for (const mode of ["combined", "dense-combined", "off"])
  test(`a revocation only a merge recorded survives log.diffMerges=${mode}`, async () => {
    const { brain, peer, stale, valid } = await revokedHistory();
    const root = clone(brain, "merger");
    git(root, "config", "log.diffMerges", mode);
    const revoke: MtimeOperation = {
      ...parseCheckpoint(stale)[0]!,
      id: "00000000-0000-4000-8000-000000000003",
      path: other,
      kind: "revoke",
    };
    commitAndPush(peer, { [PEER]: note("Oar") }, "Describe the oar");
    write(root, LOCAL, note("Raft"));
    git(root, "add", LOCAL);
    git(root, "commit", "-qm", "Describe the raft");
    git(root, "fetch", "-q");
    git(root, "merge", "-q", "--no-ff", "--no-commit", "origin/main");
    write(root, file, encode([revoke, ...parseCheckpoint(valid)]));
    git(root, "add", file);
    git(root, "commit", "-qm", "Merge by hand");
    write(root, file, stale);
    git(root, "commit", "-qam", "Replay");
    await sync(root);
    expect(parseCheckpoint(remoteText(brain.remote))).toContainEqual(revoke);
  });

test("a fetch mapping that omits main does not make a pushed sync look diverged", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  git(
    root,
    "config",
    "--replace-all",
    "remote.origin.fetch",
    "+refs/heads/dev*:refs/remotes/origin/dev*",
  );
  expect((await sync(root)).checkpoint).toEqual({ operations: 1, boundary: "remote" });
  expect(git(root, "rev-parse", "origin/main")).toBe(git(remote, "rev-parse", "main"));
});

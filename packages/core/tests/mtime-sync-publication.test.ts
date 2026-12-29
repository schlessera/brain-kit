/** What reaches the remote, in which shape, and at what cost. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { parseCheckpoint } from "../src/lib/mtime-checkpoint";
import { withoutSigningForEach } from "./git-fixture";
import {
  cli,
  clone,
  file,
  index,
  other,
  revokedHistory,
  shareRevokedHistory,
  state,
  sync,
} from "./mtime-sync-fixture";
import {
  brainWithRemote,
  cleanupFixtures,
  commitAndPush,
  FIELD_NOTE,
  git,
  otherClone,
  syncJson,
  write,
} from "./sync-fixture";

withoutSigningForEach();
shareRevokedHistory();
afterEach(cleanupFixtures);

const note = (title: string) =>
  `---\ntitle: ${title}\ntype: note\ncreated: 2026-01-10\nupdated: 2026-01-10\n---\n\n${title}.\n`;
const remoteText = (remote: string) => git(remote, "show", "main:" + file);
const merges = (root: string) => git(root, "rev-list", "--merges", "--count", "HEAD");

// ---- F31: the ref a push publishes ----------------------------------------

test("sync push checks the main it publishes, not the branch checked out", async () => {
  const { brain, stale, valid } = await revokedHistory();
  const root = brain.root;
  git(root, "branch", "voyage");
  write(root, file, stale);
  git(root, "commit", "-qam", "Drop the revocation");
  git(root, "checkout", "-q", "voyage");
  const { code, body } = await syncJson(root, "push");
  expect(code).toBe(1);
  expect(body.detail).toContain("lacks 1 committed operation");
  expect(remoteText(brain.remote)).toBe(valid.trim());
});

test("an older branch checked out does not stop a complete main from being pushed", async () => {
  const { brain, valid } = await revokedHistory();
  const root = brain.root;
  git(root, "branch", "voyage", "HEAD~1");
  write(root, "notes/raft.md", note("Raft"));
  git(root, "add", "notes/raft.md");
  git(root, "commit", "-qm", "Describe the raft");
  git(root, "checkout", "-q", "voyage");
  const { code, body } = await syncJson(root, "push");
  expect(code, JSON.stringify(body)).toBe(0);
  expect(remoteText(brain.remote)).toBe(valid.trim());
  expect(git(root, "rev-parse", "origin/main")).toBe(git(root, "rev-parse", "main"));
});

// ---- F32: linear history --------------------------------------------------

test("an unpublished acknowledgement is rebased while only this clone wrote the checkpoint", async () => {
  const brain = brainWithRemote();
  const { root, remote } = brain;
  const peer = otherClone(brain);
  await index(root);
  for (const [round, args] of [[FIELD_NOTE], [other], ["--revoke", other]].entries()) {
    commitAndPush(peer, { [`notes/oar-${round}.md`]: note(`Oar ${round}`) }, "Describe an oar");
    await cli(root, "accept-mtime", ...args);
    const run = await sync(root);
    expect(run.steps.pull[0]!.status).toBe("rebased");
    git(peer, "pull", "-q", "--ff-only");
  }
  expect(merges(root)).toBe("0");
  expect(parseCheckpoint(remoteText(remote))).toEqual(state(root).operations);
  expect(state(root).operations).toHaveLength(3);
});

test("a checkpoint both clones wrote is still merged, and keeps every operation", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const root = brain.root;
  const revoke = {
    ...parseCheckpoint(valid)[0]!,
    id: crypto.randomUUID(),
    kind: "revoke" as const,
    observed: [],
    path: "me/identity.md",
  };
  const theirs = JSON.stringify({
    version: 1,
    operations: [...parseCheckpoint(valid), revoke],
  });
  commitAndPush(peer, { [file]: theirs + "\n" }, "Revoke another");
  await cli(root, "accept-mtime", other);
  const run = await sync(root);
  expect(run.steps.pull[0]!.status).toBe("merged");
  expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(4);
});

test("a rebase does not follow a remote that wrote and withdrew the same checkpoint", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = clone(brain, "third");
  const extra = {
    ...parseCheckpoint(stale)[0]!,
    id: crypto.randomUUID(),
    kind: "revoke" as const,
    path: other,
  };
  const grown =
    JSON.stringify({ version: 1, operations: [...parseCheckpoint(valid), extra] }) + "\n";
  // The same patch on both sides, which a rebase skips, and then its reversal.
  commitAndPush(peer, { [file]: grown }, "Revoke another");
  commitAndPush(peer, { [file]: valid }, "Withdraw it");
  write(root, file, grown);
  git(root, "commit", "-qam", "Revoke it here too");
  const { code, body } = await syncJson(root, "pull");
  expect(code, body.reason).toBe(0);
  expect(body.status).toBe("merged");
  expect(parseCheckpoint(git(root, "show", "HEAD:" + file))).toContainEqual(extra);
});

// ---- F33: the cost of what stays local ------------------------------------

test("withheld acknowledgements do not each cost a Git process", async () => {
  const { root, remote } = brainWithRemote();
  const paths = Array.from({ length: 12 }, (_, i) => `notes/oar-${i}.md`);
  for (const path of paths) write(root, path, note(path));
  git(root, "add", "notes");
  git(root, "commit", "-qm", "Describe the oars");
  await index(root);
  await sync(root);
  const count = async () => {
    const spawned = spyOn(Bun, "spawnSync");
    try {
      await sync(root);
      return spawned.mock.calls.length;
    } finally {
      spawned.mockRestore();
    }
  };
  // Half are acknowledged as edited text that no commit holds any more. The
  // other half still hold it, hidden from the commit.
  const withhold = async (dropped: string[], hidden: string[]) => {
    for (const path of [...dropped, ...hidden]) write(root, path, note(path) + "\nDraft.\n");
    await index(root);
    for (const path of [...dropped, ...hidden]) await cli(root, "accept-mtime", path);
    for (const path of dropped) write(root, path, note(path));
    git(root, "update-index", "--skip-worktree", ...hidden);
    return count();
  };
  const two = await withhold(paths.slice(0, 1), paths.slice(1, 2));
  const twelve = await withhold(paths.slice(2, 7), paths.slice(7));
  expect(state(root).operations).toHaveLength(12);
  expect(git(remote, "ls-tree", "main", "--", file)).toBe("");
  expect(twelve).toBe(two);
});

// ---- F36: the owner's merge attributes ------------------------------------

for (const resume of [false, true])
  test(`a union merge attribute cannot corrupt the checkpoint (resume: ${resume})`, async () => {
    const { brain, peer, valid } = await revokedHistory();
    const root = brain.root;
    commitAndPush(peer, { ".gitattributes": ".brain-cache/* merge=union\n" }, "Join the caches");
    await sync(root);
    const revoke = {
      ...parseCheckpoint(valid)[0]!,
      id: crypto.randomUUID(),
      kind: "revoke" as const,
      observed: [],
      path: "me/identity.md",
    };
    const theirs = JSON.stringify({
      version: 1,
      operations: [...parseCheckpoint(valid), revoke],
    });
    commitAndPush(peer, { [file]: theirs + "\n" }, "Revoke another");
    if (resume) {
      rmSync(indexDbPath(root));
      const mine = { ...revoke, id: crypto.randomUUID(), path: other };
      write(
        root,
        file,
        JSON.stringify({ version: 1, operations: [...parseCheckpoint(valid), mine] }) + "\n",
      );
      git(root, "commit", "-qam", "Revoke here");
      git(root, "fetch", "-q");
      git(root, "merge", "-q", "--no-ff", "--no-commit", "origin/main");
      expect(() => parseCheckpoint(readFileSync(join(root, file), "utf8"))).toThrow();
    } else await cli(root, "accept-mtime", other);
    await sync(root);
    expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(4);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

test("an invalid checkpoint the owner staged in a merge still waits for the owner", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = brain.root;
  commitAndPush(peer, { [file]: stale }, "Drop the revocation");
  write(root, "notes/oar.md", note("Oar"));
  git(root, "add", "notes/oar.md");
  git(root, "commit", "-qm", "Describe an oar");
  git(root, "fetch", "-q");
  git(root, "merge", "-q", "--no-ff", "--no-commit", "origin/main");
  write(root, file, "{mast\n");
  git(root, "add", file);
  const { code, body } = await syncJson(root, "run");
  expect(code).toBe(1);
  expect(body.reason).toContain("Invalid or unsupported");
  expect(readFileSync(join(root, file), "utf8")).toBe("{mast\n");
  expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
});

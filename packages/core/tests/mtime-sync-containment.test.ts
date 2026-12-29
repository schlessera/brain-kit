/** Damaged acknowledgement state holds back acknowledgements, not content. */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { openDatabase } from "../src/lib/db";
import { parseCheckpoint } from "../src/lib/mtime-checkpoint";
import type { MtimeOperation } from "../src/lib/mtime-operations";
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
  gitMayFail,
  syncJson,
  write,
} from "./sync-fixture";

withoutSigningForEach();
shareRevokedHistory();
afterEach(cleanupFixtures);

const LOCAL = "notes/raft.md";
const PEER = "notes/oar.md";
const note = (title: string) =>
  `---\ntitle: ${title}\ntype: note\ncreated: 2026-01-10\nupdated: 2026-01-10\n---\n\n${title}.\n`;
const BAD = '{"version":1,"operations":[mast\n';
const encode = (operations: MtimeOperation[]) => JSON.stringify({ version: 1, operations }) + "\n";
const remoteText = (remote: string) => git(remote, "show", "main:" + file);
const holds = (remote: string, path: string) =>
  gitMayFail(remote, "cat-file", "-e", "main:" + path) === 0;

function breakIndex(root: string): Buffer {
  for (const suffix of ["-wal", "-shm"]) rmSync(indexDbPath(root) + suffix, { force: true });
  const bytes = Buffer.alloc(8192, 0x41);
  writeFileSync(indexDbPath(root), bytes);
  return bytes;
}

// ---- F28: the disposable index --------------------------------------------

test("an unreadable index does not hold back content, and nothing overwrites it", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const root = brain.root;
  commitAndPush(peer, { [PEER]: note("Oar") }, "Describe the oar");
  const bytes = breakIndex(root);
  write(root, LOCAL, note("Raft"));
  const { code, body } = await syncJson(root, "run");
  expect(code).toBe(1);
  expect(body.status).toBe("failed");
  expect(body.reason).toContain("acknowledgements");
  expect(body.reason).toContain("file is not a database");
  expect(body.checkpoint).toEqual({ operations: 2, boundary: "none", contentSynced: true });
  expect(body.steps.push.at(-1).status).toBe("pushed");
  expect(holds(brain.remote, LOCAL)).toBe(true);
  expect(existsSync(join(root, PEER))).toBe(true);
  expect(remoteText(brain.remote)).toBe(valid.trim());
  expect(readFileSync(indexDbPath(root)).equals(bytes)).toBe(true);
  // A rebuilt index recovers the revocation, and sync completes again.
  rmSync(indexDbPath(root));
  await index(root);
  expect(
    state(root)
      .operations.map((op) => op.kind)
      .sort(),
  ).toEqual(["accept", "revoke"]);
  await sync(root);
});

test("sync pull integrates over an unreadable index and says it was not updated", async () => {
  const { brain, peer } = await revokedHistory();
  commitAndPush(peer, { [PEER]: note("Oar") }, "Describe the oar");
  breakIndex(brain.root);
  const { code, body } = await syncJson(brain.root, "pull");
  expect(code).toBe(0);
  expect(body.status).toBe("fast-forwarded");
  expect(body.reason).toContain("file is not a database");
  expect(existsSync(join(brain.root, PEER))).toBe(true);
});

test("invalid rows in the index do not hold back content", async () => {
  const brain = brainWithRemote();
  const root = brain.root;
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  const db = openDatabase(indexDbPath(root));
  db.run("UPDATE mtime_operations SET hash = 'raft'");
  db.close();
  write(root, LOCAL, note("Raft"));
  const { code, body } = await syncJson(root, "run");
  expect(code).toBe(1);
  expect(body.reason).toContain("Invalid operations");
  expect(holds(brain.remote, LOCAL)).toBe(true);
  expect(holds(brain.remote, file)).toBe(false);
});

// ---- F29: the committed checkpoint ----------------------------------------

/** `root` has pulled a malformed checkpoint with plain git and has a new note. */
async function malformedHead(bad = (_valid: string) => BAD) {
  const history = await revokedHistory();
  const root = clone(history.brain, "third");
  await index(root);
  commitAndPush(history.peer, { [file]: bad(history.valid) }, "Merge by hand");
  git(root, "pull", "-q", "--ff-only");
  write(root, LOCAL, note("Raft"));
  return { ...history, root, remote: history.brain.remote };
}

for (const correction of ["complete", "stale"] as const)
  for (const verb of ["run", "pull"])
    test(`sync ${verb} takes an upstream ${correction} correction of a malformed HEAD`, async () => {
      const { brain, root, remote, peer, valid, stale } = await malformedHead();
      rmSync(indexDbPath(root));
      commitAndPush(peer, { [file]: correction === "stale" ? stale : valid }, "Correct it");
      if (verb === "pull") {
        git(root, "add", LOCAL);
        git(root, "commit", "-qm", "Describe the raft");
      }
      const { code, body } = await syncJson(root, verb);
      expect(code, body.reason).toBe(0);
      expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
      expect(gitMayFail(root, "merge-base", "--is-ancestor", "origin/main", "HEAD")).toBe(0);
      if (verb === "run") {
        expect(remoteText(remote)).toBe(valid.trim());
        expect(holds(remote, LOCAL)).toBe(true);
      }
      if (verb === "pull") return;
      const fresh = clone(brain, "fresh");
      await index(fresh);
      expect(state(fresh).operations).toEqual(parseCheckpoint(git(fresh, "show", "HEAD:" + file)));
    });

test("an uncorrected malformed HEAD still syncs content, and a local correction restores it", async () => {
  const { root, remote, peer, stale, valid } = await malformedHead();
  await cli(root, "accept-mtime", other);
  const pending = state(root).operations;
  commitAndPush(peer, { [PEER]: note("Oar") }, "Describe the oar");
  const { code, body } = await syncJson(root, "run");
  expect(code).toBe(1);
  expect(body.reason).toContain("Invalid or unsupported");
  expect(body.checkpoint.boundary).toBe("none");
  expect(holds(remote, LOCAL)).toBe(true);
  expect(existsSync(join(root, PEER))).toBe(true);
  // There is no checkpoint to join, so the content is rebased as usual.
  expect(git(root, "rev-list", "--merges", "HEAD~2..HEAD")).toBe("");
  expect(remoteText(remote)).toBe(BAD.trim());
  expect(state(root).operations).toEqual(pending);
  // The owner's correction is stale. History still supplies the revocation.
  write(root, file, stale);
  await sync(root);
  expect(parseCheckpoint(remoteText(remote))).toEqual(pending);
  for (const op of parseCheckpoint(valid)) expect(pending).toContainEqual(op);
});

test("a malformed checkpoint committed only here is not published", async () => {
  const { brain, valid } = await revokedHistory();
  const root = brain.root;
  write(root, file, BAD);
  git(root, "commit", "-qam", "Merge by hand");
  expect((await syncJson(root, "push")).body.status).toBe("rejected");
  expect((await syncJson(root, "run")).code).toBe(1);
  expect(remoteText(brain.remote)).toBe(valid.trim());
});

test("a HEAD that contradicts itself is replaced by the upstream correction", async () => {
  const { root, remote, peer, valid } = await malformedHead((good) => {
    const [op, ...rest] = parseCheckpoint(good);
    return encode([op!, { ...op!, path: other }, ...rest]);
  });
  rmSync(indexDbPath(root));
  commitAndPush(peer, { [file]: valid }, "Correct it");
  await sync(root);
  expect(remoteText(remote)).toBe(valid.trim());
});

test("an upstream that turns a committed revocation into an acceptance is refused", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const root = brain.root;
  const changed = parseCheckpoint(valid).map((op) => ({
    ...op,
    kind: "accept" as const,
    observed: [],
  }));
  commitAndPush(peer, { [file]: encode(changed) }, "Reuse the ID");
  rmSync(indexDbPath(root));
  const { code, body } = await syncJson(root, "run");
  expect(code).toBe(1);
  expect(body.reason).toContain("Conflicting operation ID");
  expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
});

for (const verb of ["run", "pull", "push"])
  test(`sync ${verb} refuses a HEAD that turns a revocation into an acceptance`, async () => {
    const { brain, valid } = await revokedHistory();
    const root = brain.root;
    const changed = parseCheckpoint(valid).map((op) => ({
      ...op,
      kind: "accept" as const,
      observed: [],
    }));
    rmSync(indexDbPath(root));
    write(root, file, encode(changed));
    git(root, "commit", "-qam", "Reuse the ID");
    const { code, body } = await syncJson(root, verb);
    expect(code).toBe(1);
    expect(JSON.stringify(body)).toContain("Conflicting operation ID");
    expect(remoteText(brain.remote)).toBe(valid.trim());
  });

test("a malformed checkpoint committed here does not replace a newer upstream one", async () => {
  const { brain, peer, stale } = await revokedHistory();
  const root = clone(brain, "third");
  write(root, file, BAD);
  git(root, "commit", "-qam", "Merge by hand");
  const head = git(root, "rev-parse", "HEAD");
  const revoke = {
    ...parseCheckpoint(stale)[0]!,
    id: crypto.randomUUID(),
    kind: "revoke" as const,
    path: other,
  };
  const newer = encode([...parseCheckpoint(git(peer, "show", "HEAD:" + file)), revoke]);
  commitAndPush(peer, { [file]: newer }, "Revoke another");
  const { code, body } = await syncJson(root, "pull");
  expect(code).toBe(1);
  expect(body.status).toBe("merge-failed");
  expect(body.reason).toContain("Invalid or unsupported");
  expect(body.conflicts).toEqual([]);
  expect(git(root, "rev-parse", "HEAD")).toBe(head);
  expect(git(root, "status", "--porcelain")).toBe("");
});

test("a malformed HEAD and a different malformed upstream wait for the owner", async () => {
  const { root, peer } = await malformedHead();
  const head = git(root, "rev-parse", "HEAD");
  commitAndPush(peer, { [file]: "{" }, "Merge by hand again");
  const { code, body } = await syncJson(root, "pull");
  expect(code).toBe(1);
  expect(body.status).toBe("merge-failed");
  expect(git(root, "rev-parse", "HEAD")).toBe(head);
});

for (const staged of [false, true])
  test(`a malformed edit of the checkpoint does not hold back content (staged: ${staged})`, async () => {
    const { brain, valid } = await revokedHistory();
    const root = brain.root;
    write(root, file, BAD);
    if (staged) git(root, "add", file);
    write(root, LOCAL, note("Raft"));
    const { code, body } = await syncJson(root, "run");
    expect(code).toBe(1);
    expect(body.status).toBe("failed");
    expect(body.reason).toContain("checkpoint: ");
    expect(holds(brain.remote, LOCAL)).toBe(true);
    expect(remoteText(brain.remote)).toBe(valid.trim());
    expect(readFileSync(join(root, file), "utf8")).toBe(BAD);
  });

test("deleting a malformed checkpoint rebuilds it from the history behind it", async () => {
  const { root, remote, valid } = await malformedHead();
  rmSync(indexDbPath(root));
  rmSync(join(root, file));
  await sync(root);
  expect(remoteText(remote)).toBe(valid.trim());
});

test("a content conflict over a malformed HEAD is concluded and pushed", async () => {
  const { root, remote, peer } = await malformedHead();
  write(peer, LOCAL, note("Raft of cedar"));
  git(peer, "add", LOCAL);
  git(peer, "commit", "-qm", "Describe a cedar raft");
  git(peer, "push", "-q", "origin", "main");
  const { body } = await syncJson(root, "run");
  expect(body.steps.pull[0].status).toBe("conflicted");
  expect(body.steps.conclude.at(-1).outcome).toBe("committed");
  expect(body.reason).toContain("Invalid or unsupported");
  expect(remoteText(remote)).toBe(BAD.trim());
  expect(git(root, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "main"));
});

// ---- Git configuration ----------------------------------------------------

test("line endings Git converts do not block a merge that restores a revocation", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = clone(brain, "crlf");
  git(root, "config", "core.autocrlf", "true");
  rmSync(join(root, file));
  git(root, "checkout", "--", file);
  expect(readFileSync(join(root, file), "utf8")).toEndWith("\r\n");
  commitAndPush(peer, { [file]: stale }, "Replay");
  await sync(root);
  expect(remoteText(brain.remote)).toBe(valid.trim());
  expect(git(root, "status", "--porcelain")).toBe("");
});

test("line endings the owner changed without conversion are restored", async () => {
  const { brain, valid } = await revokedHistory();
  write(brain.root, file, valid.replace("\n", "\r\n"));
  await sync(brain.root);
  expect(readFileSync(join(brain.root, file), "utf8")).toBe(valid);
});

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

import { afterEach, expect, setSystemTime, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { openDatabase } from "../src/lib/db";
import { initContext } from "../src/lib/context";
import { repairDetection } from "../src/lib/hygiene-repair";
import { silentEdits } from "../src/lib/hygiene";
import { parseCheckpoint, unionOperations } from "../src/lib/mtime-checkpoint";
import { readOperations } from "../src/lib/mtime-operations";
import { runSync } from "../src/lib/sync/run";
import { runCliInProcess } from "./cli-in-process-runner";
import { withoutSigningForEach } from "./git-fixture";
import {
  brainWithRemote,
  cleanupFixtures,
  commitAndPush,
  envFor,
  FIELD_NOTE,
  git,
  gitMayFail,
  judgeWith,
  otherClone,
  prePushHook,
  syncJson,
  write,
  type Brain,
} from "./sync-fixture";

withoutSigningForEach();
afterEach(cleanupFixtures);

const file = ".mtime-acknowledgements.json";
const other = "context/current-focus.md";

function clone(brain: Brain, name: string) {
  const root = otherClone(brain, name);
  symlinkSync(join(brain.root, "node_modules"), join(root, "node_modules"));
  return root;
}

async function cli(root: string, ...args: string[]) {
  const result = await runCliInProcess(root, [...args, "--json"]);
  expect(result.code, result.stderr).toBe(0);
}

async function index(root: string, date = "2026-07-12") {
  const at = new Date(date + "T12:00:00Z");
  for (const path of [FIELD_NOTE, other, "me/identity.md"]) utimesSync(join(root, path), at, at);
  await cli(root, "index", "--force");
}

function state(root: string) {
  const db = openDatabase(indexDbPath(root), { readonly: true });
  try {
    return { operations: readOperations(db), flagged: silentEdits(db).map((row) => row.path) };
  } finally {
    db.close();
  }
}

async function sync(root: string) {
  const run = await runSync(await envFor(root, judgeWith(null)));
  expect(run.status, run.reason).toBe("complete");
  return run;
}

test("sync commits a deterministic snapshot and leaves a concurrent acknowledgement pending", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  expect(existsSync(join(root, file))).toBe(false);
  const captured = state(root).operations;
  const hook = ".git/hooks/pre-commit";
  write(
    root,
    hook,
    `#!/bin/sh
set -e
if [ -f ${file} ] && [ ! -f .git/accepted ]; then
  touch .git/accepted
  bun "${join(import.meta.dir, "../src/cli/brain.ts")}" accept-mtime ${other} --json
fi
`,
  );
  chmodSync(join(root, hook), 0o755);
  const first = await syncJson(root, "run");
  expect(first.code, first.stderr + JSON.stringify(first.body)).toBe(0);
  expect(existsSync(join(root, file))).toBe(true);
  expect(first.body.checkpoint).toEqual({ operations: 1, boundary: "remote" });
  expect(JSON.parse(git(remote, "show", "main:" + file))).toEqual({
    version: 1,
    operations: captured,
  });
  const pending = state(root).operations;
  expect(pending).toHaveLength(2);
  expect((await sync(root)).checkpoint).toEqual({ operations: 2, boundary: "remote" });
  const bytes = readFileSync(join(root, file), "utf8");
  expect(JSON.parse(bytes).operations).toEqual(pending);
  const before = git(root, "rev-parse", "HEAD");
  await sync(root);
  expect(readFileSync(join(root, file), "utf8")).toBe(bytes);
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
});

test("divergent replicas union by identity, keep concurrent revocations and reject stale replay", async () => {
  const brain = brainWithRemote();
  const west = brain.root;
  const east = clone(brain, "east");
  await index(west);
  await index(east, "2026-07-11");
  try {
    setSystemTime(new Date("2026-07-12T23:00:00Z"));
    expect(state(east).flagged).toContain("me/identity.md");
    expect(state(west).flagged).toContain(other);
    await cli(west, "accept-mtime", "me/identity.md");
    await cli(west, "accept-mtime", FIELD_NOTE);
    await sync(west);
    const stale = readFileSync(join(west, file), "utf8");
    setSystemTime(new Date("2026-07-12T01:00:00Z"));
    await cli(east, "accept-mtime", other);
    await cli(east, "accept-mtime", "--revoke", FIELD_NOTE);
    const left = state(west).operations;
    const right = state(east).operations;
    const merged = await sync(east);
    expect(merged.steps.pull[0].status).toBe("merged");
    expect(merged.checkpoint).toEqual({ operations: 4, boundary: "remote" });
    await sync(west);
    expect(state(west).operations).toEqual(state(east).operations);
    expect(state(east).flagged).not.toContain("me/identity.md");
    expect(unionOperations(right, left, right)).toEqual(state(west).operations);
    expect(unionOperations(left, right)).toEqual(state(west).operations);
    expect(state(west).flagged).toContain(FIELD_NOTE);
    expect(state(west).flagged).not.toContain(other);
    expect(readFileSync(join(west, file), "utf8")).toBe(readFileSync(join(east, file), "utf8"));

    // Replay a complete old snapshot, omitting both the tombstone and
    // the unrelated acceptance. Even a clean fast-forward cannot erase them.
    write(east, file, stale);
    git(east, "commit", "-qam", "Replay the early voyage log");
    git(east, "push", "-q");
    await sync(west);
    expect(JSON.parse(git(brain.remote, "show", "main:" + file)).operations).toHaveLength(4);
    expect(state(west).flagged).toContain(FIELD_NOTE);
    await cli(west, "accept-mtime", FIELD_NOTE);
    await sync(west);
    await sync(east);
    expect(state(east).flagged).not.toContain(FIELD_NOTE);
    expect(state(east).operations).toEqual(state(west).operations);
    const db = openDatabase(indexDbPath(east));
    try {
      db.run("UPDATE documents SET content_hash=? WHERE path=?", ["f".repeat(64), FIELD_NOTE]);
      expect(silentEdits(db).some((row) => row.path === FIELD_NOTE)).toBe(true);
    } finally {
      db.close();
    }
  } finally {
    setSystemTime();
  }
});

test("checkpoint failures distinguish an uncommitted export from a rejected push and recover", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  const old = readFileSync(join(root, file), "utf8");
  await cli(root, "accept-mtime", "--revoke", FIELD_NOTE);
  const env = await envFor(root, judgeWith(null));

  // The target cannot be safely replaced. Its previous bytes and the
  // committed checkpoint remain intact.
  rmSync(join(root, file));
  write(root, ".git/saved", old);
  symlinkSync(".git/saved", join(root, file));
  const failed = await runSync(env);
  expect(failed.status).toBe("failed");
  expect(failed.checkpoint).toEqual({ boundary: "none", operations: 2 });
  expect(failed.reason).toContain("regular file");
  expect(readFileSync(join(root, file), "utf8")).toBe(old);
  expect(git(root, "show", "HEAD:" + file)).toBe(old.trim());
  expect(state(root).flagged).toContain(FIELD_NOTE);
  rmSync(join(root, file));
  git(root, "restore", file);

  const hook = ".git/hooks/pre-commit";
  write(root, hook, "#!/bin/sh\nexit 1\n");
  chmodSync(join(root, hook), 0o755);
  const refused = await runSync(env);
  expect(refused.status).toBe("failed");
  expect(refused.reason).toContain("Checkpoint commit failed");
  expect(refused.checkpoint?.boundary).toBe("none");
  expect(readFileSync(join(root, file), "utf8")).toBe(old);
  expect(git(root, "status", "--porcelain", "--", file)).toBe("");
  rmSync(join(root, hook));

  prePushHook(root, "exit 1");
  const rejected = await runSync(env);
  expect(rejected.status).toBe("failed");
  expect(rejected.checkpoint).toEqual({ boundary: "local", operations: 2 });
  expect(git(remote, "show", "main:" + file)).toBe(old.trim());
  expect(JSON.parse(git(root, "show", "HEAD:" + file)).operations).toEqual(state(root).operations);
  git(root, "config", "--unset", "core.hooksPath");
  expect((await sync(root)).checkpoint?.boundary).toBe("remote");
  expect(git(remote, "show", "main:" + file)).toBe(git(root, "show", "HEAD:" + file));
});

test("unsupported versions and conflicting IDs cannot overwrite a good checkpoint", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  const bytes = git(root, "show", "HEAD:" + file);
  const [op] = parseCheckpoint(bytes);
  const env = await envFor(root, judgeWith(null));
  for (const bad of [
    { version: 2, operations: [] },
    { version: 1, operations: [{ ...op, kind: "revoke" }] },
  ]) {
    write(root, file, JSON.stringify(bad));
    const failed = await runSync(env);
    expect(failed.status).toBe("failed");
    expect(failed.reason).toContain(file);
    expect(git(remote, "show", "main:" + file)).toBe(bytes);
    expect(git(root, "show", "HEAD:" + file)).toBe(bytes);
    expect(state(root).operations).toEqual([op]);
  }
});

test("rebuild and a fresh clone recover the committed snapshot only, by exact path and bytes", async () => {
  const brain = brainWithRemote();
  const { root } = brain;
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await cli(root, "accept-mtime", "me/identity.md");
  await sync(root);
  const known = state(root).operations;
  await cli(root, "accept-mtime", "--revoke", FIELD_NOTE);
  await cli(root, "accept-mtime", other);
  const pending = state(root).operations;
  await index(root);
  expect(state(root).operations).toEqual(pending);
  expect(state(root).flagged).toContain(FIELD_NOTE);
  expect(state(root).flagged).not.toContain(other);

  // A crash after atomic publication but before commit must not move
  // the rebuild boundary. Leave the unpublished bytes in the working tree.
  write(root, file, JSON.stringify({ version: 1, operations: pending }) + "\n");
  rmSync(indexDbPath(root));
  await index(root, "2026-07-11");
  expect(state(root).flagged).not.toContain(FIELD_NOTE);
  expect(state(root).flagged).toContain(other);
  expect(state(root).operations).toEqual(known);
  const fresh = clone(brain, "fresh");
  await index(fresh, "2026-07-10");
  expect(state(fresh).operations).toEqual(known);
  expect(state(fresh).flagged).not.toContain(FIELD_NOTE);
  expect(state(fresh).flagged).toContain(other);
  const original = readFileSync(join(fresh, FIELD_NOTE), "utf8");
  write(fresh, FIELD_NOTE, original + "\nRow at dawn.\n");
  write(fresh, "health/other-shore.md", original);
  rmSync(join(fresh, ".brain-index"), { recursive: true });
  await index(fresh, "2026-07-10");
  expect(state(fresh).flagged).toContain(FIELD_NOTE);
  expect(state(fresh).flagged).toContain("health/other-shore.md");
  expect(state(fresh).flagged).not.toContain("me/identity.md");
});

test("two clones rebuild the same causal state despite skewed clocks, replay and re-acceptance", async () => {
  const brain = brainWithRemote();
  const west = clone(brain, "west");
  const east = clone(brain, "east");
  await index(west);
  await index(east, "2026-07-11");
  try {
    setSystemTime(new Date("2026-07-12T23:00:00Z"));
    await cli(west, "accept-mtime", FIELD_NOTE);
    await sync(west);
    const stale = readFileSync(join(west, file), "utf8");
    setSystemTime(new Date("2026-07-12T01:00:00Z"));
    await cli(east, "accept-mtime", "--revoke", FIELD_NOTE);
    await cli(east, "accept-mtime", other);
    await sync(east);
    await sync(west);
    const revoked = state(west).operations;
    expect(revoked).toHaveLength(3);
    const fresh = clone(brain, "third");
    await cli(fresh, "index");
    expect(state(fresh).operations).toEqual(revoked);
    for (const root of [west, east]) {
      rmSync(join(root, ".brain-index"), { recursive: true });
      await index(root, root === west ? "2026-07-12" : "2026-07-11");
      expect(state(root).operations).toEqual(revoked);
      expect(state(root).flagged).toContain(FIELD_NOTE);
      expect(state(root).flagged).not.toContain(other);
    }
    write(west, file, stale);
    await sync(west);
    expect(state(west).flagged).toContain(FIELD_NOTE);
    await cli(east, "accept-mtime", FIELD_NOTE);
    await sync(east);
    await sync(west);
    const accepted = state(east).operations;
    expect(accepted).toHaveLength(4);
    for (const root of [west, east]) {
      rmSync(join(root, ".brain-index"), { recursive: true });
      await index(root, root === west ? "2026-07-12" : "2026-07-11");
      expect(state(root).operations).toEqual(accepted);
      expect(state(root).flagged).not.toContain(FIELD_NOTE);
      expect(state(root).flagged).not.toContain(other);
    }
  } finally {
    setSystemTime();
  }
});

test("an invalid committed checkpoint warns without disabling document indexing", async () => {
  const { root } = brainWithRemote();
  write(root, file, '{"version":42,"operations":[]}\n');
  git(root, "add", file);
  git(root, "commit", "-qm", "Unsupported checkpoint format");
  const result = await runCliInProcess(root, ["index", "--force", "--json"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toContain("Could not restore mechanical-edit acknowledgements");
  expect(result.stderr).toContain(file);
  expect(JSON.parse(result.stdout).total).toBeGreaterThan(0);
  expect(state(root).operations).toEqual([]);
  expect(state(root).flagged).toContain(FIELD_NOTE);
});

test("a clone without a database cannot push a checkpoint deletion over remote tombstones", async () => {
  const brain = brainWithRemote();
  await index(brain.root);
  await cli(brain.root, "accept-mtime", FIELD_NOTE);
  await cli(brain.root, "accept-mtime", "--revoke", FIELD_NOTE);
  await sync(brain.root);
  const bytes = git(brain.remote, "show", "main:" + file);
  const fresh = clone(brain, "unindexed");
  git(fresh, "rm", "-q", file);
  git(fresh, "commit", "-qm", "Omit the checkpoint");
  expect(existsSync(indexDbPath(fresh))).toBe(false);
  const run = await sync(fresh);
  expect(run.checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(bytes);
  expect(git(fresh, "show", "HEAD:" + file)).toBe(bytes);
  await index(fresh);
  expect(state(fresh).flagged).toContain(FIELD_NOTE);
});

test("repair detection keeps local operations when the committed checkpoint reuses an ID", async () => {
  const { root } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  const local = state(root).operations;
  write(
    root,
    file,
    JSON.stringify({ version: 1, operations: [{ ...local[0], kind: "revoke" }] }) + "\n",
  );
  git(root, "commit", "-qam", "Conflicting voyage record");
  const result = await runCliInProcess(root, ["index", "--force", "--json"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Conflicting mechanical-edit operation ID");
  const detection = await repairDetection(await initContext({ root }), new Date("2026-07-12"));
  const flagged = detection.candidates
    .filter((c) => c.category === "silent-edit")
    .map((c) => c.path);
  expect(flagged).not.toContain(FIELD_NOTE);
  expect(flagged).toContain("me/identity.md");
  expect(state(root).operations).toEqual(local);
});

async function revokedHistory() {
  const brain = brainWithRemote();
  await index(brain.root);
  await cli(brain.root, "accept-mtime", FIELD_NOTE);
  await sync(brain.root);
  const stale = readFileSync(join(brain.root, file), "utf8");
  await cli(brain.root, "accept-mtime", "--revoke", FIELD_NOTE);
  await sync(brain.root);
  const valid = readFileSync(join(brain.root, file), "utf8");
  return { brain, stale, valid, peer: otherClone(brain) };
}

test("pull rejects bad incoming data before moving HEAD and can fetch a correction", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const root = brain.root;
  const before = git(root, "rev-parse", "HEAD");
  const conflicting = JSON.parse(valid);
  conflicting.operations.find((op: { kind: string }) => op.kind === "revoke").kind = "accept";
  for (const bad of [JSON.stringify(conflicting), '{"version":42,"operations":[]}']) {
    commitAndPush(peer, { [file]: bad }, "Conflicting voyage record");
    const result = await syncJson(root, "run");
    expect(result.code).toBe(1);
    expect(result.body.reason).toContain(file);
    expect(git(root, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(root, file), "utf8")).toBe(valid);
    rmSync(indexDbPath(root));
    await index(root);
    expect(state(root).flagged).toContain(FIELD_NOTE);
  }
  commitAndPush(peer, { [file]: valid }, "Restore the voyage record");
  expect((await sync(root)).checkpoint).toEqual({ operations: 2, boundary: "remote" });
});

for (const indexed of [true, false]) {
  test(`standalone pull preserves committed tombstones through rebuild (indexed: ${indexed})`, async () => {
    const { brain, peer, stale, valid } = await revokedHistory();
    const root = indexed ? brain.root : clone(brain, "unindexed");
    if (indexed) await cli(root, "accept-mtime", other);
    commitAndPush(peer, { [file]: stale }, "Replay the log");
    const pulled = await syncJson(root, "pull");
    expect(pulled.code, JSON.stringify(pulled.body)).toBe(0);
    expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
    if (indexed) expect(state(root).operations).toHaveLength(3);
    rmSync(indexDbPath(root), { force: true });
    await index(root);
    expect(state(root).flagged).toContain(FIELD_NOTE);
    expect(state(root).operations).toHaveLength(2);
  });
}

test("a rejected integration commit leaves the old checkpoint recoverable without a database", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = clone(brain, "unindexed");
  commitAndPush(peer, { [file]: stale }, "Replay the log");
  const hook = ".git/hooks/pre-commit";
  write(root, hook, "#!/bin/sh\nexit 1\n");
  chmodSync(join(root, hook), 0o755);
  const refused = await syncJson(root, "run");
  expect(refused.code).toBe(1);
  expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
  expect(refused.body.checkpoint).toEqual({ operations: 2, boundary: "local" });
  expect(existsSync(indexDbPath(root))).toBe(false);
  rmSync(join(root, hook));
  expect((await sync(root)).checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
});

for (const replay of [true, false]) {
  test(`unrelated merge conflict reports fetched durability and retains tombstones on resume (replay: ${replay})`, async () => {
    const { brain, peer, stale, valid } = await revokedHistory();
    const root = clone(brain, "unindexed");
    const script = "scripts/backup.sh";
    write(root, script, "#!/bin/sh\necho mast\n");
    git(root, "commit", "-qam", "Mast");
    commitAndPush(
      peer,
      { [file]: replay ? stale : valid, [script]: "#!/bin/sh\necho raft\n" },
      "Raft",
    );
    const paused = await syncJson(root, "run");
    expect(paused.code).toBe(3);
    expect(paused.body.checkpoint).toEqual({
      operations: 2,
      boundary: replay ? "local" : "remote",
    });
    expect(existsSync(indexDbPath(root))).toBe(false);
    write(root, script, "#!/bin/sh\necho mast raft\n");
    git(root, "add", script);
    const retry = await syncJson(root, "run");
    expect(retry.code, JSON.stringify(retry.body)).toBe(0);
    expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
    await index(root);
    expect(state(root).flagged).toContain(FIELD_NOTE);
  });
}

test("an explicit fetch target prevents a stale remote-tracking ref from proving publication", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  git(brain.root, "config", "--unset-all", "remote.origin.fetch");
  commitAndPush(peer, { [file]: stale }, "Omit the revocation");
  const run = await sync(brain.root);
  expect(run.checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
});

test("sync resumes an identical staged first export but preserves different owner staging", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  const bytes = JSON.stringify({ version: 1, operations: state(root).operations }) + "\n";
  const separate = '{"version":1,"operations":[]}\n';
  write(root, file, separate);
  git(root, "add", file);
  write(root, file, bytes);
  const refused = await syncJson(root, "run");
  expect(refused.code).toBe(1);
  expect(git(root, "show", ":" + file)).toBe(separate.trim());
  expect(readFileSync(join(root, file), "utf8")).toBe(bytes);
  git(root, "add", file);
  const retry = await syncJson(root, "run");
  expect(retry.code, JSON.stringify(retry.body)).toBe(0);
  expect(git(remote, "show", "main:" + file)).toBe(bytes.trim());
});

test("a revoke cannot claim observations or change the saved snapshot", async () => {
  const { brain, valid } = await revokedHistory();
  const malformed = JSON.parse(valid);
  const revoke = {
    ...malformed.operations.find((op: { kind: string }) => op.kind === "revoke"),
    id: crypto.randomUUID(),
  };
  revoke.observed = [revoke.id];
  malformed.operations.push(revoke);
  write(brain.root, file, JSON.stringify(malformed));
  expect((await syncJson(brain.root, "run")).code).toBe(1);
  expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
});

test("invalid UTF-8 is refused in working, staged and incoming checkpoints before it can change paths", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const root = brain.root;
  const data = Buffer.from(valid);
  data[data.indexOf(FIELD_NOTE)] = 0xff;
  writeFileSync(join(root, file), data);
  const failed = await syncJson(root, "run");
  expect(failed.code).toBe(1);
  expect(failed.body.reason).toContain("UTF-8");
  expect(readFileSync(join(root, file))).toEqual(data);
  git(root, "add", file);
  write(root, file, valid);
  const staged = await syncJson(root, "run");
  expect(staged.code).toBe(1);
  expect(staged.body.reason).toContain("UTF-8");
  git(root, "restore", "--staged", file);
  writeFileSync(join(peer, file), data);
  git(peer, "commit", "-qam", "Damaged record");
  git(peer, "push", "-q", "origin", "main");
  const pull = await syncJson(root, "pull");
  expect(pull.code).toBe(1);
  expect(pull.body.reason).toContain("UTF-8");
  expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
});

test("resume after writing a pull union before git add preserves the committed revocation", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = clone(brain, "unindexed");
  commitAndPush(peer, { [file]: stale }, "Replay the log");
  git(root, "fetch", "-q", "origin");
  git(root, "merge", "--no-ff", "--no-commit", "origin/main");
  expect(git(root, "show", ":" + file)).toBe(stale.trim());
  write(root, file, valid);
  expect((await sync(root)).checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
});

test("resuming a conflicted pull does not overwrite the owner's unstaged resolution", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = clone(brain, "unindexed");
  const extra = { ...parseCheckpoint(stale)[0], id: crypto.randomUUID(), path: other };
  const local = JSON.stringify({ version: 1, operations: [...parseCheckpoint(valid), extra] });
  write(root, file, local);
  git(root, "commit", "-qam", "Add the second log");
  commitAndPush(peer, { [file]: stale }, "Replay the log");
  git(root, "fetch", "-q", "origin");
  expect(gitMayFail(root, "merge", "--no-edit", "origin/main")).toBe(1);
  const generated = readFileSync(join(root, file), "utf8");
  const owner = valid + "\n";
  write(root, file, owner);
  const refused = await syncJson(root, "run");
  expect(refused.code).toBe(1);
  expect(readFileSync(join(root, file), "utf8")).toBe(owner);
  expect(git(root, "ls-files", "-u", file)).not.toBe("");
  write(root, file, generated);
  expect((await sync(root)).checkpoint).toEqual({ operations: 3, boundary: "remote" });
});

test("a refused merge can retry a restaged checkpoint absent from the incoming diff", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const root = clone(brain, "unindexed");
  write(root, file, stale);
  git(root, "commit", "-qam", "Omit the revocation");
  commitAndPush(peer, { "scripts/backup.sh": "#!/bin/sh\necho raft\n" }, "Update the script");
  const hook = ".git/hooks/pre-commit";
  write(root, hook, "#!/bin/sh\nexit 1\n");
  chmodSync(join(root, hook), 0o755);
  const refused = await syncJson(root, "run");
  expect(refused.code).toBe(1);
  expect(git(root, "show", ":" + file)).toBe(valid.trim());
  rmSync(join(root, hook));
  expect((await sync(root)).checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
});

test("capture refuses a malformed local operation before committing it", async () => {
  const { root } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", "--revoke", FIELD_NOTE);
  const db = openDatabase(indexDbPath(root));
  try {
    db.run("UPDATE mtime_operations SET observed=json_array(id)");
  } finally {
    db.close();
  }
  const before = git(root, "rev-parse", "HEAD");
  const refused = await syncJson(root, "run");
  expect(refused.code).toBe(1);
  expect(refused.body.reason).toContain(file);
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(root, file))).toBe(false);
});

test("a rejected push still reports a fetched main containing every operation in another order", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const reversed = JSON.stringify({ version: 1, operations: parseCheckpoint(valid).reverse() });
  commitAndPush(peer, { [file]: reversed }, "Reorder the log");
  prePushHook(brain.root, "exit 1");
  const failed = await syncJson(brain.root, "run");
  expect(failed.code).toBe(1);
  expect(failed.body.checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(reversed);
});

for (const verb of ["run", "conclude"]) {
  test(`sync ${verb} preserves local operations when an interrupted merge reuses a pending ID`, async () => {
    const brain = brainWithRemote();
    const root = brain.root;
    await index(root);
    await cli(root, "accept-mtime", FIELD_NOTE);
    const pending = state(root).operations;
    const incoming = JSON.stringify({
      version: 1,
      operations: [{ ...pending[0], kind: "revoke" }],
    });
    commitAndPush(otherClone(brain), { [file]: incoming }, "Conflicting voyage record");
    git(root, "fetch", "-q", "origin");
    git(root, "merge", "--no-ff", "--no-commit", "origin/main");
    const before = git(root, "rev-parse", "HEAD");
    const refused = await syncJson(root, verb);
    expect(refused.code).toBe(1);
    expect(git(root, "rev-parse", "HEAD")).toBe(before);
    expect(git(root, "show", ":" + file)).toBe(incoming);
    expect(state(root).operations).toEqual(pending);
  });
}

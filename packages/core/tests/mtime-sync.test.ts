import { afterEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, utimesSync } from "node:fs";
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
  envFor,
  FIELD_NOTE,
  git,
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

/** Operations survive real histories: replays, retries, standalone verbs,
 * misleading refs and refused commits. Private paths never enter them. */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { initContext } from "../src/lib/context";
import { repairDetection } from "../src/lib/hygiene-repair";
import { parseCheckpoint } from "../src/lib/mtime-checkpoint";
import type { MtimeOperation } from "../src/lib/mtime-operations";
import { runCliInProcess } from "./cli-in-process-runner";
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
  prePushHook,
  syncJson,
  write,
} from "./sync-fixture";

withoutSigningForEach();
shareRevokedHistory();
afterEach(cleanupFixtures);

const SCRIPT = "scripts/backup.sh";
const PRIVATE = "notes/calypso-secret.md";
const SECRET_NOTE =
  "---\ntitle: Calypso\ntype: note\ncreated: 2026-01-10\nupdated: 2026-01-10\n---\n\nThe raft is hidden.\n";

const remoteOps = (remote: string) => parseCheckpoint(git(remote, "show", "main:" + file));
const headOps = (root: string) => parseCheckpoint(git(root, "show", "HEAD:" + file));
const ids = (operations: MtimeOperation[]) => operations.map((op) => op.id).sort();
const encode = (operations: MtimeOperation[]) => JSON.stringify({ version: 1, operations }) + "\n";

function hook(root: string, name: string, body: string): string {
  const path = join(root, ".git/hooks", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// ---- what may leave this clone -------------------------------------------

test("a Git-ignored note stays searchable, and its path and hash never enter a commit", async () => {
  const { root, remote } = brainWithRemote();
  write(root, ".gitignore", readFileSync(join(root, ".gitignore"), "utf8") + PRIVATE + "\n");
  git(root, "commit", "-qam", "Keep the hidden shore local");
  write(root, PRIVATE, SECRET_NOTE);
  await index(root);
  await cli(root, "accept-mtime", PRIVATE);
  await cli(root, "accept-mtime", "--revoke", PRIVATE);
  await cli(root, "accept-mtime");
  const secret = state(root).operations.filter((op) => op.path === PRIVATE);
  expect(secret).toHaveLength(3);
  const run = await syncJson(root, "run");
  expect(run.code, JSON.stringify(run.body)).toBe(0);
  const history = git(remote, "log", "-p", "main");
  expect(history).not.toContain(secret[0]!.path + '"');
  expect(history).not.toContain(secret[0]!.hash);
  expect(remoteOps(remote).some((op) => op.path === FIELD_NOTE)).toBe(true);
  expect(run.body.checkpoint).toEqual({
    operations: remoteOps(remote).length,
    boundary: "remote",
  });
  // The acknowledgement still works here.
  expect(state(root).operations.filter((op) => op.path === PRIVATE)).toEqual(secret);
  expect(state(root).flagged).not.toContain(PRIVATE);
});

test("an acknowledgement waits for its exact bytes to be committed, then follows them", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  const committed = readFileSync(join(root, FIELD_NOTE), "utf8");
  // An uncommitted draft of a tracked note, marked so that Git never lists it.
  write(root, FIELD_NOTE, committed + "\nHidden draft.\n");
  git(root, "update-index", "--skip-worktree", FIELD_NOTE);
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  expect(git(remote, "ls-tree", "main", "--", file)).toBe("");
  expect(state(root).operations).toHaveLength(1);
  // Once the draft is committed, the same sync publishes its acknowledgement.
  git(root, "update-index", "--no-skip-worktree", FIELD_NOTE);
  git(root, "commit", "-qam", "Publish the draft");
  await sync(root);
  expect(remoteOps(remote)).toEqual(state(root).operations);
  // A new note is committed and acknowledged in one sync.
  write(root, "notes/raft.md", SECRET_NOTE);
  await index(root);
  await cli(root, "accept-mtime", "notes/raft.md");
  await sync(root);
  expect(remoteOps(remote).some((op) => op.path === "notes/raft.md")).toBe(true);
});

test("an acknowledgement of committed bytes is published while the working copy differs", async () => {
  const { root, remote } = brainWithRemote();
  const committed = readFileSync(join(root, FIELD_NOTE), "utf8");
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  write(root, FIELD_NOTE, committed + "\nHidden draft.\n");
  git(root, "update-index", "--skip-worktree", FIELD_NOTE);
  await sync(root);
  expect(remoteOps(remote)).toHaveLength(1);
  expect(remoteOps(remote)).toEqual(state(root).operations);
});

test("a tracked note that Git's filters rewrite still publishes its acknowledgement", async () => {
  const { root, remote } = brainWithRemote();
  write(root, ".gitattributes", "health/*.md text eol=crlf\n");
  write(root, FIELD_NOTE, readFileSync(join(root, FIELD_NOTE), "utf8").replaceAll("\n", "\r\n"));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "Windows line endings");
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  expect(remoteOps(remote)).toEqual(state(root).operations);
});

test("a revocation of a published acknowledgement is published after the note is untracked", async () => {
  const { root, remote } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  await cli(root, "accept-mtime", "--revoke", FIELD_NOTE);
  git(root, "rm", "-q", "--cached", FIELD_NOTE);
  write(root, ".gitignore", readFileSync(join(root, ".gitignore"), "utf8") + FIELD_NOTE + "\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "Keep the shore local from now on");
  await sync(root);
  expect(
    remoteOps(remote)
      .map((op) => op.kind)
      .sort(),
  ).toEqual(["accept", "revoke"]);
});

// ---- F16, F17: loss that a comparison of two tips cannot see --------------

for (const verb of ["run", "pull"]) {
  test(`a retried rebase keeps the revocation that a merge had recovered (${verb})`, async () => {
    const { brain, peer, stale, valid } = await revokedHistory();
    const root = clone(brain, "unindexed");
    write(root, file, stale);
    git(root, "commit", "-qam", "Omit the revocation");
    commitAndPush(peer, { [SCRIPT]: "#!/bin/sh\necho raft\n" }, "Update the script");
    prePushHook(root, "exit 1");
    expect((await syncJson(root, verb)).code).toBe(verb === "run" ? 1 : 0);
    expect(ids(headOps(root))).toEqual(ids(parseCheckpoint(valid)));
    git(root, "config", "--unset", "core.hooksPath");

    // Both checkpoints are now equal. After a pull, a rebase would drop the
    // merge's resolution and replay the omission, and its repair is refused. A
    // run had committed the repair by itself, which a rebase replays too.
    const merged = git(root, "rev-list", "--merges", "origin/main..HEAD") !== "";
    expect(merged).toBe(verb === "pull");
    commitAndPush(peer, { [SCRIPT]: "#!/bin/sh\necho raft and sail\n" }, "Update it again");
    const refusing = hook(root, "pre-commit", "exit 1");
    expect((await syncJson(root, verb)).code).toBe(merged ? 1 : 0);
    expect(ids(headOps(root))).toEqual(ids(parseCheckpoint(valid)));
    rmSync(refusing);
    await sync(root);
    expect(ids(remoteOps(brain.remote))).toEqual(ids(parseCheckpoint(valid)));
    await index(root);
    expect(state(root).flagged).toContain(FIELD_NOTE);
  });
}

for (const pretty of [false, true]) {
  test(`two identical stale replays keep the revocation of their common base (pretty: ${pretty})`, async () => {
    const { brain, peer, stale, valid } = await revokedHistory();
    const root = clone(brain, "unindexed");
    write(root, file, stale);
    git(root, "commit", "-qam", "Local replay");
    const incoming = pretty ? JSON.stringify(JSON.parse(stale), null, 2) + "\n" : stale;
    commitAndPush(peer, { [file]: incoming }, "Remote replay");
    const pulled = await syncJson(root, "pull");
    expect(pulled.code, JSON.stringify(pulled.body)).toBe(0);
    expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
    await index(root);
    expect(state(root).flagged).toContain(FIELD_NOTE);
  });
}

// ---- F18: standalone commit and push --------------------------------------

for (const planned of [false, true]) {
  test(`standalone sync commit unions a replaced checkpoint with HEAD (plan file: ${planned})`, async () => {
    const { brain, stale, valid } = await revokedHistory();
    const root = clone(brain, "unindexed");
    const extra = {
      ...parseCheckpoint(stale)[0]!,
      id: "00000000-0000-4000-8000-000000000001",
      path: other,
    };
    write(root, file, encode([...parseCheckpoint(stale), extra]));
    write(root, SCRIPT, "#!/bin/sh\necho mast\n");
    const args = ["commit"];
    if (planned) {
      const plan = await syncJson(root, "commit", "--plan");
      write(root, ".git/plan.json", JSON.stringify(plan.body));
      args.push("--plan-file", join(root, ".git/plan.json"));
    }
    const result = await syncJson(root, ...args);
    expect(result.code, JSON.stringify(result.body)).toBe(0);
    expect(ids(headOps(root))).toEqual(ids([...parseCheckpoint(valid), extra]));
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(root, "show", "HEAD:" + SCRIPT)).toContain("mast");
    expect((await syncJson(root, "push")).code).toBe(0);
    expect(ids(remoteOps(brain.remote))).toEqual(ids(headOps(root)));
  });
}

/** A clone with an edited checkpoint, script and note, and how to apply a plan to them. */
async function plannedCheckpoint() {
  const { brain, stale, valid } = await revokedHistory();
  const root = clone(brain, "unindexed");
  const extra = {
    ...parseCheckpoint(stale)[0]!,
    id: "00000000-0000-4000-8000-000000000001",
    path: other,
  };
  write(root, file, encode([...parseCheckpoint(stale), extra]));
  write(root, SCRIPT, "#!/bin/sh\necho mast\n");
  // Its body changed, so applying a plan that names it also bumps `updated`.
  write(root, FIELD_NOTE, readFileSync(join(root, FIELD_NOTE), "utf8") + "\nTie the rope.\n");
  const apply = (commits: { subject: string; files: string[] }[]) => {
    const plan = commits.map(({ subject, files }) => ({
      subject,
      domains: ["note"],
      files: files.map((path) => ({ path, status: "M" })),
      body: "",
    }));
    write(root, ".git/plan.json", JSON.stringify({ commits: plan }));
    return syncJson(root, "commit", "--plan-file", join(root, ".git/plan.json"));
  };
  const seen = () => ({
    head: git(root, "rev-parse", "HEAD"),
    status: git(root, "status", "--porcelain"),
    staged: git(root, "ls-files", "--stage"),
    files: [file, SCRIPT, FIELD_NOTE].map((path) => readFileSync(join(root, path), "utf8")),
  });
  return { root, apply, seen, operations: ids([...parseCheckpoint(valid), extra]) };
}

const good = { subject: "Record the mast", files: [file] };
const rest = { subject: "Tie the rope", files: [FIELD_NOTE, SCRIPT] };
const missing = "notes/missing.md";
const REFUSED = {
  "an outside path beside the checkpoint": [rest, { ...good, files: [file, missing] }],
  "an outside path in another group": [{ ...rest, files: [missing] }, good],
  "an outside path in a later group": [good, { ...rest, files: [missing] }],
  "a blank subject on the checkpoint": [rest, { ...good, subject: " " }],
  "a blank subject on another group": [{ ...rest, subject: "" }, good],
  "the checkpoint in two groups": [good, good, rest],
  "the checkpoint beside others in two groups": [{ ...rest, files: [file, SCRIPT] }, good],
  "an empty group": [rest, { ...good, files: [] }, good],
  "another path in two groups": [rest, { ...rest, files: [SCRIPT] }, good],
};
for (const [name, commits] of Object.entries(REFUSED))
  test(`a plan with ${name} is refused whole`, async () => {
    const { apply, seen } = await plannedCheckpoint();
    const before = seen();
    const { code, body } = await apply(commits);
    expect(seen()).toEqual(before);
    expect(code).toBe(1);
    // One answer for each group as given, the checkpoint's too.
    expect(body.commits.map((commit: { subject: string }) => commit.subject)).toEqual(
      commits.map((commit) => commit.subject),
    );
    const errors = body.commits.map((commit: { error?: string }) => commit.error);
    expect(errors.filter((error?: string) => error?.startsWith("refused: "))).toHaveLength(1);
    expect(errors.filter((error?: string) => error?.startsWith("not applied: "))).toHaveLength(
      commits.length - 1,
    );
    expect(body.bumped).toEqual([]);
  });

for (const [name, commits, made] of [
  ["only the checkpoint", [good], 1],
  ["the checkpoint beside other files", [{ ...rest, files: [file, FIELD_NOTE, SCRIPT] }], 2],
  ["the checkpoint and other groups", [good, rest], 2],
] as const)
  test(`a plan with ${name} commits the union`, async () => {
    const { root, apply, operations } = await plannedCheckpoint();
    const { code, body } = await apply(commits.map((c) => ({ ...c, files: [...c.files] })));
    expect(code, JSON.stringify(body)).toBe(0);
    expect(body.commits).toHaveLength(made);
    expect(body.bumped).toEqual(made === 1 ? [] : [FIELD_NOTE]);
    expect(ids(headOps(root))).toEqual(operations);
    expect(git(root, "status", "--porcelain") === "").toBe(made === 2);
  });

test("a planned commit that Git refuses does not hold back the checkpoint", async () => {
  const { root, apply, operations } = await plannedCheckpoint();
  hook(
    root,
    "commit-msg",
    'read -r line < "$1"; [ "$line" != "Tie the rope" ] || { echo "no rope" >&2; exit 1; }',
  );
  const { code, body } = await apply([rest, good]);
  expect(code).toBe(1);
  expect(body.commits[0].error).toContain("no rope");
  expect(body.commits[1].sha).toBe(git(root, "rev-parse", "HEAD"));
  expect(ids(headOps(root))).toEqual(operations);
  expect(git(root, "status", "--porcelain")).toContain(`M ${SCRIPT}`);
});

test("standalone sync commit restores an omission-only edit and refuses an invalid one", async () => {
  const { brain, stale, valid } = await revokedHistory();
  const root = clone(brain, "unindexed");
  const before = git(root, "rev-parse", "HEAD");
  for (const edit of [stale, null]) {
    if (edit === null) rmSync(join(root, file));
    else write(root, file, edit);
    const result = await syncJson(root, "commit");
    expect(result.code, JSON.stringify(result.body)).toBe(0);
    expect(readFileSync(join(root, file), "utf8")).toBe(valid);
    expect(git(root, "rev-parse", "HEAD")).toBe(before);
  }
  write(root, file, "{}\n");
  const refused = await syncJson(root, "commit");
  expect(refused.code).toBe(1);
  expect(JSON.stringify(refused.body)).toContain(file);
  expect(readFileSync(join(root, file), "utf8")).toBe("{}\n");
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
});

for (const verb of ["push", "post-sync"]) {
  test(`sync ${verb} does not publish a HEAD that dropped a committed operation`, async () => {
    const { brain, stale, valid } = await revokedHistory();
    const root = clone(brain, "unindexed");
    write(root, file, stale);
    git(root, "commit", "-qam", "Omit the revocation");
    // post-sync pushes only when it has a derived cache to commit.
    write(root, ".brain-cache/contexts.jsonl", '{"k":"mast","v":"oak"}\n');
    const result = await syncJson(root, verb);
    if (verb === "push") {
      expect(result.code).toBe(1);
      expect(result.body.status).toBe("rejected");
      expect(result.body.detail).toContain("brain sync");
    } else expect(result.body.cacheCommit).toContain("push rejected");
    expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
    await sync(root);
    expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
  });
}

// ---- F19, F25: which ref is the remote ------------------------------------

test("a local branch named origin/main cannot pose as the fetched remote", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  git(brain.root, "branch", "origin/main");
  commitAndPush(peer, { [file]: stale }, "Replay the log");
  const run = await syncJson(brain.root, "run");
  expect(run.code, JSON.stringify(run.body)).toBe(0);
  expect(run.body.checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(git(brain.remote, "show", "main:" + file)).toBe(valid.trim());
});

for (const verb of ["run", "push"]) {
  test(`sync ${verb} without a fetch mapping knows the main it pushed`, async () => {
    const { root, remote } = brainWithRemote();
    await index(root);
    await cli(root, "accept-mtime", FIELD_NOTE);
    git(root, "config", "--unset-all", "remote.origin.fetch");
    if (verb === "push") {
      git(root, "tag", "main"); // The branch must be named in full.
      write(root, SCRIPT, "#!/bin/sh\necho mast\n");
      git(root, "commit", "-qam", "Mast");
    }
    const run = await syncJson(root, verb);
    expect(run.code, JSON.stringify(run.body)).toBe(0);
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(git(root, "rev-parse", "HEAD"));
    expect(git(root, "rev-parse", "refs/remotes/origin/main")).toBe(git(root, "rev-parse", "HEAD"));
    if (verb === "run") {
      expect(run.body.checkpoint).toEqual({ operations: 1, boundary: "remote" });
      expect(run.body.steps.postSync[0].sync).toBe("complete");
    }
  });
}

// ---- F20: restoring against the local operations --------------------------

test("restore refuses an observation that names a different local operation", async () => {
  const { root } = brainWithRemote();
  await index(root);
  await cli(root, "accept-mtime", other);
  const local = state(root).operations;
  await cli(root, "accept-mtime", "--revoke", FIELD_NOTE);
  const hash = state(root).operations.find((op) => op.path === FIELD_NOTE)!.hash;
  await sync(root);
  const known = state(root).operations;
  const sparse: MtimeOperation = {
    id: "00000000-0000-4000-8000-000000000002",
    path: "me/identity.md",
    hash,
    kind: "accept",
    observed: [local[0]!.id],
  };
  const good = git(root, "rev-parse", "HEAD");
  write(root, file, encode([sparse]));
  git(root, "commit", "-qam", "Sparse voyage record");
  const result = await runCliInProcess(root, ["index", "--force", "--json"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("Could not restore mechanical-edit acknowledgements");
  expect(state(root).operations).toEqual(known);
  const detection = await repairDetection(await initContext({ root }), new Date("2026-07-12"));
  const flagged = detection.candidates
    .filter((c) => c.category === "silent-edit")
    .map((c) => c.path);
  expect(flagged).toContain(FIELD_NOTE);
  expect(flagged).toContain("me/identity.md");
  git(root, "reset", "-q", "--hard", good);
  await sync(root);
});

// ---- F22 to F24: concluding and reporting ---------------------------------

/** `root` has stopped on a script conflict in a merge that brings a revoke. */
async function pausedWithRevoke() {
  const brain = brainWithRemote();
  const root = brain.root;
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  await sync(root);
  const peer = clone(brain, "peer");
  await index(peer);
  await cli(peer, "accept-mtime", "--revoke", FIELD_NOTE);
  write(peer, SCRIPT, "#!/bin/sh\necho raft\n");
  await sync(peer);
  write(root, SCRIPT, "#!/bin/sh\necho mast\n");
  const paused = await syncJson(root, "run");
  expect(paused.code).toBe(3);
  write(root, SCRIPT, "#!/bin/sh\necho mast raft\n");
  git(root, "add", SCRIPT);
  return { brain, root };
}

for (const verb of ["conclude", "run"]) {
  test(`sync ${verb} imports the tombstones it commits, so a later accept observes them`, async () => {
    const { brain, root } = await pausedWithRevoke();
    if (verb === "run") git(root, "remote", "set-url", "origin", join(brain.base, "gone.git"));
    const done = await syncJson(root, verb);
    expect(done.code, JSON.stringify(done.body)).toBe(verb === "run" ? 1 : 0);
    expect(headOps(root)).toHaveLength(2);
    if (verb === "run") {
      expect(done.body.reason).toContain("fetch-failed");
      expect(done.body.checkpoint).toEqual({ operations: 2, boundary: "local" });
      git(root, "remote", "set-url", "origin", brain.remote);
    }
    expect(state(root).operations).toEqual(headOps(root));
    await cli(root, "accept-mtime", FIELD_NOTE);
    await sync(root);
    expect(state(root).flagged).not.toContain(FIELD_NOTE);
  });
}

test("a refused integration commit reports the whole attempted union as unrecoverable", async () => {
  const brain = brainWithRemote();
  const root = brain.root;
  const peer = clone(brain, "peer");
  await index(root);
  await index(peer);
  await cli(peer, "accept-mtime", "--revoke", other);
  await sync(peer);
  await cli(root, "accept-mtime", FIELD_NOTE);
  prePushHook(root, "exit 1");
  // Commit locally before the refusal, so HEAD holds this clone's operation.
  git(root, "remote", "set-url", "origin", join(brain.base, "gone.git"));
  expect((await syncJson(root, "run")).body.checkpoint).toEqual({
    operations: 1,
    boundary: "local",
  });
  git(root, "remote", "set-url", "origin", brain.remote);
  git(root, "config", "--unset", "core.hooksPath");
  const refusing = hook(root, "pre-commit", "exit 1");
  const refused = await syncJson(root, "run");
  expect(refused.code).toBe(1);
  expect(refused.body.checkpoint).toEqual({ operations: 2, boundary: "none" });
  expect(refused.body.report).toContain("Mechanical-edit checkpoint: none (2 operations)");
  rmSync(refusing);
  expect((await sync(root)).checkpoint).toEqual({ operations: 2, boundary: "remote" });
});

// ---- F26: identity is the bytes -------------------------------------------

test("an invalid byte does not inherit the acknowledgement of U+FFFD", async () => {
  const { root } = brainWithRemote();
  const path = "me/identity.md";
  const text = readFileSync(join(root, path), "utf8") + "\nMast \ufffd oak.\n";
  write(root, path, text);
  git(root, "commit", "-qam", "Describe the mast");
  await index(root);
  await cli(root, "accept-mtime", path);
  await sync(root);
  const bytes = Buffer.from(text);
  const at = bytes.indexOf(Buffer.from("\ufffd"));
  writeFileSync(
    join(root, path),
    Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff]), bytes.subarray(at + 3)]),
  );
  rmSync(indexDbPath(root));
  await index(root);
  expect(state(root).flagged).toContain(path);
  expect(existsSync(join(root, file))).toBe(true);
});

test("only accept-mtime takes --revoke, and a command that refuses it records nothing", async () => {
  const { root } = brainWithRemote();
  await index(root);
  const before = git(root, "rev-parse", "HEAD");
  for (const args of [
    ["tags", "--apply", "--redundant", "--revoke"],
    ["sync", "run", "--revoke"],
    ["index", "--revoke"],
  ]) {
    const result = await runCliInProcess(root, [...args, "--json"]);
    expect(result.code, args.join(" ")).toBe(1);
    expect(result.stderr).toContain("Unknown flag: --revoke");
  }
  expect(state(root).operations).toEqual([]);
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
  expect(git(root, "status", "--porcelain")).toBe("");
});

test("an ignored checkpoint file keeps acknowledgements local without failing the sync", async () => {
  const { root, remote } = brainWithRemote();
  write(root, ".gitignore", readFileSync(join(root, ".gitignore"), "utf8") + ".brain-cache/\n");
  git(root, "commit", "-qam", "Keep the caches local");
  await index(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  expect((await sync(root)).checkpoint).toEqual({ operations: 1, boundary: "none" });
  expect(git(remote, "ls-tree", "main", "--", file)).toBe("");
  expect(state(root).operations).toHaveLength(1);
});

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

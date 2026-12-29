/** What the owner did to the checkpoint here holds back acknowledgements, not
 * content, also once the remote has moved, and none of it is lost. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { openDatabase } from "../src/lib/db";
import { parseCheckpoint } from "../src/lib/mtime-checkpoint";
import type { MtimeOperation } from "../src/lib/mtime-operations";
import { putCheckpointBack, setCheckpointAside } from "../src/lib/sync/mtime-aside";
import { runSync } from "../src/lib/sync/run";
import { withoutSigningForEach } from "./git-fixture";
import { cli, clone, file, index, other, revokedHistory, state, sync } from "./mtime-sync-fixture";
import {
  brainWithRemote,
  cleanupFixtures,
  commitAndPush,
  envFor,
  FIELD_NOTE,
  git,
  gitMayFail,
  judgeWith,
  prePushHook,
  syncJson,
  write,
} from "./sync-fixture";
import { runCliInProcess } from "./cli-in-process-runner";

withoutSigningForEach();
afterEach(cleanupFixtures);

const LOCAL = "notes/raft.md";
const PEER = "notes/oar.md";
const BAD = '{"version":1,"operations":[mast\n';
const note = (title: string) =>
  `---\ntitle: ${title}\ntype: note\ncreated: 2026-01-10\nupdated: 2026-01-10\n---\n\n${title}.\n`;
const encode = (operations: MtimeOperation[]) => JSON.stringify({ version: 1, operations }) + "\n";
const ids = (operations: MtimeOperation[]) => operations.map((op) => op.id).sort();
const remoteText = (remote: string) => git(remote, "show", "main:" + file);
const holds = (remote: string, path: string) =>
  gitMayFail(remote, "cat-file", "-e", "main:" + path) === 0;
const staged = (root: string) => git(root, "ls-files", "-s", "--", file);
const asides = (root: string) =>
  readdirNames(join(root, ".git")).filter((name) => name.startsWith("BRAIN_SYNC_CHECKPOINT"));
const readdirNames = (path: string) => [
  ...new Bun.Glob("BRAIN*").scanSync({ cwd: path, onlyFiles: false }),
];

/** `valid` with one more revocation, as another clone would publish it. */
const extended = (valid: string, id = "00000000-0000-4000-8000-000000000003") =>
  encode([
    { ...parseCheckpoint(valid)[0]!, id, path: other, kind: "revoke", observed: [] },
    ...parseCheckpoint(valid),
  ]);

/** What a peer pushes before the sync under test. */
const PEER_CHANGES = {
  "peer note": () => ({ [PEER]: note("Oar") }),
  "peer checkpoint": (valid: string) => ({ [PEER]: note("Oar"), [file]: extended(valid) }),
};
type PeerChange = keyof typeof PEER_CHANGES;
const CHANGES = Object.keys(PEER_CHANGES) as PeerChange[];

// ---- F37: correcting a malformed checkpoint here --------------------------

describe("a local correction of a malformed checkpoint", () => {
  for (const how of ["valid", "stale", "deleted"] as const)
    for (const verb of ["run", "pull"] as const)
      test(`is taken by sync ${verb} after a peer moved the remote (${how})`, async () => {
        const { brain, peer, valid, stale } = await revokedHistory();
        const root = clone(brain, "third");
        await index(root);
        commitAndPush(peer, { [file]: BAD }, "Merge by hand");
        git(root, "pull", "-q", "--ff-only");
        write(root, LOCAL, note("Raft"));
        if (how === "deleted") rmSync(join(root, file));
        else write(root, file, how === "valid" ? valid : stale);
        if (verb === "pull") {
          git(root, "add", "-A", "notes", file);
          git(root, "commit", "-qm", "Correct it");
        }
        commitAndPush(peer, { [PEER]: note("Oar") }, "Describe the oar");
        const { code, body } = await syncJson(root, verb);
        expect(code, body.reason).toBe(0);
        expect(existsSync(join(root, PEER))).toBe(true);
        expect(git(root, "show", "HEAD:" + file)).toBe(valid.trim());
        if (verb === "pull") return;
        expect(remoteText(brain.remote)).toBe(valid.trim());
        expect(holds(brain.remote, LOCAL)).toBe(true);
      });
});

// ---- F38: opting out of a published checkpoint ----------------------------

/** Take the published checkpoint out of Git and ignore it. */
function optOut(root: string, opts: { keep?: boolean; commit?: boolean } = {}) {
  git(root, "rm", "-q", "--cached", file);
  if (opts.keep === false) rmSync(join(root, file));
  const ignore = join(root, ".gitignore");
  const before = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  writeFileSync(ignore, `${before}\n/${file}\n`);
  if (opts.commit === false) return;
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "Keep acknowledgements here");
}

describe("opting out of a published checkpoint", () => {
  for (const keep of [true, false])
    for (const change of [null, ...CHANGES])
      test(`publishes content and keeps the operations here (keep: ${keep}, ${change})`, async () => {
        const { brain, peer, valid } = await revokedHistory();
        const root = brain.root;
        const known = state(root).operations;
        optOut(root, { keep });
        if (change) commitAndPush(peer, PEER_CHANGES[change](valid), "Describe the oar");
        write(root, LOCAL, note("Raft"));
        await sync(root);
        expect(holds(brain.remote, LOCAL)).toBe(true);
        expect(holds(brain.remote, file)).toBe(false);
        expect(gitMayFail(root, "cat-file", "-e", "HEAD:" + file)).not.toBe(0);
        for (const op of known) expect(state(root).operations).toContainEqual(op);
        if (change === "peer checkpoint") expect(state(root).operations).toHaveLength(3);
        if (keep) expect(readFileSync(join(root, file), "utf8")).toBe(valid);
        // Later acknowledgements stay here too.
        await cli(root, "accept-mtime", other);
        await sync(root);
        expect(holds(brain.remote, file)).toBe(false);
        expect(git(root, "status", "--porcelain")).toBe("");
      });

  test("reaches a clone that only pulls, which keeps what it knew", async () => {
    const { brain, peer } = await revokedHistory();
    symlinkSync(join(brain.root, "node_modules"), join(peer, "node_modules"));
    await index(peer);
    const known = state(peer).operations;
    expect(known).toHaveLength(2);
    optOut(brain.root);
    await sync(brain.root);
    write(peer, LOCAL, note("Raft"));
    await sync(peer);
    expect(holds(brain.remote, LOCAL)).toBe(true);
    expect(holds(brain.remote, file)).toBe(false);
    expect(state(peer).operations).toEqual(known);
  });

  for (const strategy of ["rebase", "merge"] as const)
    test(`wins over a clone that changed the checkpoint meanwhile (${strategy})`, async () => {
      const { brain, peer, valid } = await revokedHistory();
      symlinkSync(join(brain.root, "node_modules"), join(peer, "node_modules"));
      await index(peer);
      optOut(brain.root);
      await sync(brain.root);
      write(peer, file, extended(valid));
      git(peer, "commit", "-qam", "Revoke another");
      write(peer, LOCAL, note("Raft"));
      const env = await envFor(peer, judgeWith(null));
      env.pullStrategy = strategy;
      const run = await runSync(env);
      expect(run.status, run.reason).toBe("complete");
      expect(holds(brain.remote, LOCAL)).toBe(true);
      expect(holds(brain.remote, file)).toBe(false);
      expect(state(peer).operations).toHaveLength(3);
    });

  test("wins over a malformed version a peer pushed", async () => {
    const { brain, peer } = await revokedHistory();
    optOut(brain.root);
    commitAndPush(peer, { [file]: BAD, [PEER]: note("Oar") }, "Merge by hand");
    write(brain.root, LOCAL, note("Raft"));
    await sync(brain.root);
    expect(holds(brain.remote, LOCAL)).toBe(true);
    expect(holds(brain.remote, PEER)).toBe(true);
    expect(holds(brain.remote, file)).toBe(false);
  });

  test("a deletion without an ignore rule is still restored", async () => {
    const { brain, peer, valid } = await revokedHistory();
    git(brain.root, "rm", "-q", file);
    git(brain.root, "commit", "-qm", "Tidy up");
    commitAndPush(peer, { [PEER]: note("Oar") }, "Describe the oar");
    await sync(brain.root);
    expect(remoteText(brain.remote)).toBe(valid.trim());
  });

  test("an ignore rule alone does not drop a tracked checkpoint", async () => {
    const { brain, valid } = await revokedHistory();
    write(
      brain.root,
      ".gitignore",
      readFileSync(join(brain.root, ".gitignore"), "utf8") + `\n/${file}\n`,
    );
    git(brain.root, "commit", "-qam", "Ignore it");
    await sync(brain.root);
    expect(remoteText(brain.remote)).toBe(valid.trim());
  });

  test("a clone that ignored it takes the checkpoint a peer introduces", async () => {
    const brain = brainWithRemote();
    write(brain.root, ".git/info/exclude", `/${file}\n`);
    const peer = clone(brain, "peer");
    await index(peer);
    await cli(peer, "accept-mtime", FIELD_NOTE);
    await sync(peer);
    write(brain.root, LOCAL, note("Raft"));
    await sync(brain.root);
    expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(1);
    expect(holds(brain.remote, LOCAL)).toBe(true);
  });

  test("a clone that ignored it still refuses a malformed one a peer introduces", async () => {
    const brain = brainWithRemote();
    write(brain.root, ".git/info/exclude", `/${file}\n`);
    const head = git(brain.root, "rev-parse", "HEAD");
    commitAndPush(clone(brain, "peer"), { [file]: BAD }, "Merge by hand");
    const { code, body } = await syncJson(brain.root, "pull");
    expect(code).toBe(1);
    expect(body.reason).toContain("Invalid or unsupported");
    expect(git(brain.root, "rev-parse", "HEAD")).toBe(head);
  });

  for (const change of [null, "peer note"] as const)
    test(`a staged removal is left to commit and holds back no content (${change})`, async () => {
      const { brain, peer, valid } = await revokedHistory();
      const root = brain.root;
      optOut(root, { commit: false });
      if (change) commitAndPush(peer, PEER_CHANGES[change](), "Describe the oar");
      write(root, LOCAL, note("Raft"));
      const { code, body } = await syncJson(root, "run");
      expect(code).toBe(1);
      expect<unknown>(body.checkpoint.contentSynced, body.reason).toBe(true);
      expect(body.reason).toContain("commit its removal");
      expect(holds(brain.remote, LOCAL)).toBe(true);
      expect(remoteText(brain.remote)).toBe(valid.trim());
      expect(staged(root)).toBe("");
      expect(readFileSync(join(root, file), "utf8")).toBe(valid);
      git(root, "commit", "-qm", "Keep acknowledgements here");
      await sync(root);
      expect(holds(brain.remote, file)).toBe(false);
    });
});

// ---- F39: .brain-cache is not a directory ---------------------------------

const OBSTACLES = {
  link: (root: string) => {
    const target = join(root, "..", "elsewhere");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "mtime-acknowledgements.json"), BAD);
    symlinkSync(target, join(root, ".brain-cache"));
  },
  file: (root: string) => writeFileSync(join(root, ".brain-cache"), "mast\n"),
};
const obstructed = (root: string, kind: keyof typeof OBSTACLES) => {
  const entry = lstatSync(join(root, ".brain-cache"));
  return kind === "link" ? entry.isSymbolicLink() : entry.isFile();
};

describe("a .brain-cache that is not a directory", () => {
  for (const kind of ["link", "file"] as const) {
    for (const ignored of [true, false])
      test(`does not hold back content without acknowledgements (${kind}, ignored: ${ignored})`, async () => {
        const { root, remote } = brainWithRemote();
        rmSync(join(root, ".brain-cache"), { recursive: true, force: true });
        if (ignored) write(root, ".git/info/exclude", ".brain-cache\n");
        OBSTACLES[kind](root);
        write(root, LOCAL, note("Raft"));
        const { code, body } = await syncJson(root, "run");
        expect(code, body.reason).toBe(0);
        expect(body.checkpoint).toBeUndefined();
        expect(holds(remote, LOCAL)).toBe(true);
        expect(obstructed(root, kind)).toBe(true);
      });

    test(`withholds an acknowledgement recorded here (${kind})`, async () => {
      const { root, remote } = brainWithRemote();
      await index(root);
      await cli(root, "accept-mtime", FIELD_NOTE);
      rmSync(join(root, ".brain-cache"), { recursive: true, force: true });
      OBSTACLES[kind](root);
      write(root, LOCAL, note("Raft"));
      const { code, body } = await syncJson(root, "run");
      expect(code).toBe(1);
      expect(body.reason).toContain(".brain-cache");
      expect<unknown>(body.checkpoint.contentSynced, body.reason).toBe(true);
      expect(holds(remote, LOCAL)).toBe(true);
      expect(holds(remote, file)).toBe(false);
      rmSync(join(root, ".brain-cache"));
      await sync(root);
      expect(parseCheckpoint(remoteText(remote))).toHaveLength(1);
    });

    for (const change of [null, ...CHANGES])
      test(`does not hold back content over a published checkpoint (${kind}, ${change})`, async () => {
        const { brain, peer, valid } = await revokedHistory();
        const root = brain.root;
        // Another tracked file there is not what the owner changed either.
        commitAndPush(root, { ".brain-cache/README.md": "Sea charts.\n" }, "Describe the caches");
        git(peer, "pull", "-q", "--ff-only");
        write(root, ".git/info/exclude", ".brain-cache\n");
        rmSync(join(root, ".brain-cache"), { recursive: true });
        OBSTACLES[kind](root);
        if (change) commitAndPush(peer, PEER_CHANGES[change](valid), "Describe the oar");
        write(root, LOCAL, note("Raft"));
        const { body } = await syncJson(root, "run");
        expect<unknown>(body.checkpoint?.contentSynced, body.reason).toBe(true);
        expect(holds(brain.remote, LOCAL)).toBe(true);
        expect(obstructed(root, kind)).toBe(true);
        expect(asides(root)).toEqual([]);
        if (change) expect(gitMayFail(root, "cat-file", "-e", "HEAD:" + PEER)).toBe(0);
        for (const op of parseCheckpoint(valid))
          expect(parseCheckpoint(remoteText(brain.remote))).toContainEqual(op);
        if (kind === "link")
          expect(
            readFileSync(join(root, "..", "elsewhere", "mtime-acknowledgements.json"), "utf8"),
          ).toBe(BAD);
      });
  }
});

// ---- F40: an edit left for the owner --------------------------------------

/** Ways the owner may leave the file, and what must still be there after. */
const EDITS = {
  unstaged: (root: string) => write(root, file, BAD),
  staged: (root: string) => {
    write(root, file, BAD);
    git(root, "add", file);
  },
  "staged and changed again": (root: string) => {
    write(root, file, BAD);
    git(root, "add", file);
    write(root, file, BAD + "yard\n");
  },
  "staged, then restored": (root: string, valid: string) => {
    write(root, file, BAD);
    git(root, "add", file);
    write(root, file, valid);
  },
  link: (root: string) => {
    rmSync(join(root, file));
    symlinkSync("../../ithaca.json", join(root, file));
  },
  directory: (root: string) => {
    rmSync(join(root, file));
    write(root, file + "/log.txt", "oars\n");
  },
};
type Edit = keyof typeof EDITS;

/** The file and its index entry, exactly. */
function left(root: string) {
  const path = join(root, file);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  const working = !entry
    ? null
    : entry.isSymbolicLink()
      ? ["link", readlinkSync(path)]
      : entry.isDirectory()
        ? ["directory", readFileSync(join(path, "log.txt"), "utf8")]
        : ["file", entry.mode, readFileSync(path, "utf8")];
  return { working, staged: staged(root) };
}

describe("an edit of the checkpoint left for the owner", () => {
  for (const edit of Object.keys(EDITS) as Edit[])
    for (const change of CHANGES)
      for (const ahead of [true, false])
        test(`holds back no content after a ${change} (${edit}, ahead: ${ahead})`, async () => {
          const { brain, peer, valid } = await revokedHistory();
          const root = brain.root;
          commitAndPush(peer, PEER_CHANGES[change](valid), "Describe the oar");
          EDITS[edit](root, valid);
          const before = left(root);
          if (ahead) write(root, LOCAL, note("Raft"));
          for (const _ of [1, 2]) {
            const { code, body } = await syncJson(root, "run");
            expect(code).toBe(1);
            expect(body.reason).toContain("checkpoint: ");
            expect(body.reason).not.toContain("merge-failed");
            expect<unknown>(body.checkpoint.contentSynced, body.reason).toBe(true);
            // An index entry the owner left as HEAD had it follows HEAD.
            const after = left(root);
            // So does a file the owner left as HEAD had it.
            if (edit === "staged, then restored")
              expect(after.working?.[2]).toBe(git(root, "show", "HEAD:" + file) + "\n");
            else expect(after.working).toEqual(before.working);
            if (edit.startsWith("staged")) expect(after.staged).toBe(before.staged);
            else expect(gitMayFail(root, "diff", "--cached", "--quiet")).toBe(0);
          }
          expect(existsSync(join(root, PEER))).toBe(true);
          expect(holds(brain.remote, LOCAL)).toBe(ahead);
          const published = parseCheckpoint(remoteText(brain.remote));
          expect(published).toHaveLength(change === "peer note" ? 2 : 3);
          expect(state(root).operations.length).toBeGreaterThanOrEqual(published.length);
          expect(asides(root)).toEqual([]);
          // Once the owner discards it, sync completes.
          rmSync(join(root, file), { recursive: true });
          git(root, "checkout", "HEAD", "--", file);
          await sync(root);
        });

  for (const edit of ["unstaged", "staged"] as Edit[])
    test(`survives sync pull (${edit})`, async () => {
      const { brain, peer, valid } = await revokedHistory();
      const root = brain.root;
      commitAndPush(peer, PEER_CHANGES["peer checkpoint"](valid), "Describe the oar");
      EDITS[edit](root, valid);
      const before = left(root);
      const { code, body } = await syncJson(root, "pull");
      expect(code, body.reason).toBe(0);
      expect(body.status).toBe("fast-forwarded");
      expect(left(root).working).toEqual(before.working);
      if (edit === "staged") expect(staged(root)).toBe(before.staged);
      expect(asides(root)).toEqual([]);
    });

  test("survives a conflict in content that sync resolves", async () => {
    const { brain, peer, valid } = await revokedHistory();
    const root = brain.root;
    commitAndPush(
      peer,
      { [LOCAL]: note("Raft of cedar"), [file]: extended(valid) },
      "Describe a cedar raft",
    );
    EDITS.staged(root);
    const before = left(root);
    write(root, LOCAL, note("Raft"));
    const { body } = await syncJson(root, "run");
    expect(body.steps.pull[0].status).toBe("conflicted");
    expect<unknown>(body.checkpoint.contentSynced, body.reason).toBe(true);
    expect(left(root)).toEqual(before);
    expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(3);
  });

  for (const meanwhile of [false, true])
    test(`waits while a conflict needs judgment (edited meanwhile: ${meanwhile})`, async () => {
      const { brain, peer, valid } = await revokedHistory();
      const root = brain.root;
      const code_ = "notes/raft.ts";
      commitAndPush(brain.root, { [code_]: "export const mast = 1;\n" }, "Plan the raft");
      git(peer, "pull", "-q", "--ff-only");
      commitAndPush(
        peer,
        { [code_]: "export const mast = 2;\n", [file]: extended(valid) },
        "Raise the mast",
      );
      write(root, code_, "export const mast = 3;\n");
      EDITS.staged(root);
      const before = left(root);
      const { body } = await syncJson(root, "run");
      expect<unknown>(body.status, body.reason).toBe("needs-judgment");
      expect(body.reason).toContain("BRAIN_SYNC_CHECKPOINT");
      expect(asides(root)).toHaveLength(1);
      write(root, code_, "export const mast = 5;\n");
      git(root, "add", code_);
      if (meanwhile) write(root, file, "keel\n");
      const done = await syncJson(root, "conclude");
      if (meanwhile) {
        // The newer edit stays, and so does the older one.
        expect(readFileSync(join(root, file), "utf8")).toBe("keel\n");
        expect(asides(root)).toHaveLength(1);
        expect(readFileSync(join(root, ".git", asides(root)[0]!, "working"), "utf8")).toBe(BAD);
        return;
      }
      expect(done.code, JSON.stringify(done.body)).toBe(0);
      expect(left(root)).toEqual(before);
      expect(asides(root)).toEqual([]);
      const again = await syncJson(root, "run");
      expect<unknown>(again.body.checkpoint.contentSynced, again.body.reason).toBe(true);
      expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(3);
      expect(left(root)).toEqual(before);
    });

  test("returns when a run that was stopped left it aside", async () => {
    const { brain, peer, valid } = await revokedHistory();
    const root = brain.root;
    commitAndPush(peer, PEER_CHANGES["peer checkpoint"](valid), "Describe the oar");
    EDITS.staged(root);
    const before = left(root);
    // The process dies inside the pull, after git moved HEAD.
    const hook = join(root, ".git/hooks/post-merge");
    writeFileSync(hook, `#!/bin/sh\nkill -9 "$(cut -d' ' -f4 /proc/$PPID/stat)"\n`, {
      mode: 0o755,
    });
    const killed = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../src/cli/brain.ts"), "sync", "pull", "--json"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(killed.signalCode, killed.stderr.toString()).toBe("SIGKILL");
    expect(asides(root)).toHaveLength(1);
    expect(left(root)).not.toEqual(before);
    rmSync(hook);
    write(root, LOCAL, note("Raft"));
    const { body } = await syncJson(root, "run");
    expect<unknown>(body.checkpoint.contentSynced, body.reason).toBe(true);
    expect(left(root)).toEqual(before);
    expect(asides(root)).toEqual([]);
    expect(holds(brain.remote, LOCAL)).toBe(true);
  });

  test("one that could not be put back is not given up for a newer one", async () => {
    const { brain, valid } = await revokedHistory();
    const root = brain.root;
    write(root, file, BAD);
    setCheckpointAside(root);
    expect(readFileSync(join(root, file), "utf8")).toBe(valid);
    write(root, file, "keel\n");
    setCheckpointAside(root);
    expect(putCheckpointBack(root)).toBeNull();
    expect(readFileSync(join(root, file), "utf8")).toBe("keel\n");
    expect(asides(root)).toHaveLength(1);
    expect(readFileSync(join(root, ".git", asides(root)[0]!, "working"), "utf8")).toBe(BAD);
  });

  test("a valid edit is committed, never set aside", async () => {
    const { brain, peer, valid } = await revokedHistory();
    commitAndPush(peer, PEER_CHANGES["peer note"](), "Describe the oar");
    write(brain.root, file, extended(valid));
    await sync(brain.root);
    expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(3);
  });
});

// ---- F41: unusable operations in a readable index -------------------------

describe("invalid operations in the index", () => {
  const damage = {
    "invalid hash": `UPDATE mtime_operations SET hash = 'raft' WHERE kind = 'accept' AND path = '${FIELD_NOTE}'`,
    "unreadable observations": `UPDATE mtime_operations SET observed = '[mast' WHERE kind = 'accept' AND path = '${FIELD_NOTE}'`,
  };
  for (const [name, sql] of Object.entries(damage))
    test(`are discarded by brain index --force, and only they (${name})`, async () => {
      const { brain, valid } = await revokedHistory();
      const root = brain.root;
      await cli(root, "accept-mtime", other);
      const pending = state(root).operations.find((op) => op.path === other)!;
      const db = openDatabase(indexDbPath(root));
      db.run(sql);
      db.close();
      const failed = await syncJson(root, "run");
      expect(failed.code).toBe(1);
      expect(failed.body.reason).toContain("brain index --force");
      // A plain index run says so and keeps them.
      const plain = await runCliInProcess(root, ["index", "--json"]);
      expect(plain.code).toBe(0);
      expect(plain.stderr).toContain("brain index --force");
      expect((await syncJson(root, "run")).code).toBe(1);
      const forced = await runCliInProcess(root, ["index", "--force", "--json"]);
      expect(forced.code, forced.stderr).toBe(0);
      expect(forced.stderr).toContain("Discarded 1 ");
      expect(ids(state(root).operations)).toEqual(ids([...parseCheckpoint(valid), pending]));
      await sync(root);
      expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(3);
    });

  test("a revocation with a damaged list survives brain index --force", async () => {
    const { brain, valid } = await revokedHistory();
    const root = brain.root;
    // Known only here, so nothing else could bring it back.
    await cli(root, "accept-mtime", other);
    await cli(root, "accept-mtime", "--revoke", other);
    const before = state(root).operations;
    const db = openDatabase(indexDbPath(root));
    db.run("UPDATE mtime_operations SET observed = '[mast' WHERE kind = 'revoke'");
    db.close();
    expect((await syncJson(root, "run")).code).toBe(1);
    const { stderr } = await runCliInProcess(root, ["index", "--force", "--json"]);
    expect(stderr).not.toContain("Discarded");
    expect(state(root).operations).toEqual(before);
    await sync(root);
    expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(4);
    for (const op of parseCheckpoint(valid)) expect(before).toContainEqual(op);
  });

  test("a disagreement with the committed file is the owner's to settle", async () => {
    const { brain, valid } = await revokedHistory();
    const root = brain.root;
    const db = openDatabase(indexDbPath(root));
    db.run(`UPDATE mtime_operations SET path = '${other}' WHERE kind = 'accept'`);
    db.close();
    write(root, LOCAL, note("Raft"));
    const failed = await syncJson(root, "run");
    expect(failed.body.reason).toContain("Delete the index database and run `brain index`");
    expect<unknown>(failed.body.checkpoint.contentSynced).toBe(true);
    // Either side can be the wrong one, so a rebuild takes neither.
    const before = state(root).operations;
    const forced = await runCliInProcess(root, ["index", "--force", "--json"]);
    expect(forced.stderr).toContain("Conflicting mechanical-edit operation ID");
    expect(state(root).operations).toEqual(before);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(indexDbPath(root) + suffix, { force: true });
    await index(root);
    expect(state(root).operations).toEqual(parseCheckpoint(valid));
    await sync(root);
  });

  test("a revocation the committed file turned into an acceptance can be repeated", async () => {
    const { brain, peer, valid } = await revokedHistory();
    const flipped = parseCheckpoint(valid).map((op) => ({
      ...op,
      kind: "accept" as const,
      observed: [],
    }));
    const root = clone(brain, "third");
    await index(root);
    // Published by hand with another meaning, and pulled by hand.
    commitAndPush(peer, { [file]: encode(flipped) }, "Reuse the ID");
    git(root, "pull", "-q", "--ff-only");
    const failed = await syncJson(root, "run");
    expect(failed.body.reason).toContain("Delete the index database and run `brain index`");
    // The revocation known here still counts until the owner decides.
    await runCliInProcess(root, ["index", "--force", "--json"]);
    expect(state(root).operations).toEqual(parseCheckpoint(valid));
    rmSync(join(root, ".brain-index"), { recursive: true });
    await index(root);
    await cli(root, "accept-mtime", "--revoke", FIELD_NOTE);
    await sync(root);
    expect(state(root).flagged).toContain(FIELD_NOTE);
    expect(parseCheckpoint(remoteText(brain.remote))).toHaveLength(3);
  });

  test("a rebuild over usable operations discards nothing", async () => {
    const { brain } = await revokedHistory();
    await cli(brain.root, "accept-mtime", other);
    const before = state(brain.root).operations;
    const { stderr } = await runCliInProcess(brain.root, ["index", "--force", "--json"]);
    expect(stderr).not.toContain("Discarded");
    expect(state(brain.root).operations).toEqual(before);
  });
});

test("a push the remote refuses leaves the owner's edit where it was", async () => {
  const { brain, valid } = await revokedHistory();
  prePushHook(brain.root, "exit 1");
  EDITS.staged(brain.root);
  const before = left(brain.root);
  write(brain.root, LOCAL, note("Raft"));
  expect((await syncJson(brain.root, "run")).code).toBe(1);
  expect(left(brain.root)).toEqual(before);
  expect(remoteText(brain.remote)).toBe(valid.trim());
});

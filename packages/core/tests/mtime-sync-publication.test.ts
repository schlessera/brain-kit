/** What reaches the remote, in which shape, and at what cost. */
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// ---- F49: a checkpoint Git stores in another form -------------------------

const ROT = "/usr/bin/tr a-zA-Z n-za-mN-ZA-M";
const rot = (text: string) =>
  text.replace(/[a-z]/gi, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
const filter = (clean: string, smudge: string) => ({
  "filter.rot.clean": clean,
  "filter.rot.smudge": smudge,
  "filter.rot.required": "true",
});
/** Attributes and settings under which the file is not stored as written. */
const STORED = {
  "a filter for every file": {
    attributes: "* filter=rot\n.git* -filter\n",
    config: filter(ROT, ROT),
  },
  "a required filter that fails": {
    attributes: `${file} filter=rot\n`,
    config: filter("/bin/false", "cat"),
  },
  "a line-ending rule": {
    attributes: `* -text\n${file} text\n`,
    config: { "core.autocrlf": "true", "core.safecrlf": "true" },
  },
  "another encoding": { attributes: `${file} working-tree-encoding=UTF-16LE\n`, config: {} },
};

async function acknowledged(stored: (typeof STORED)[keyof typeof STORED]) {
  const brain = brainWithRemote();
  const { root } = brain;
  for (const [key, value] of Object.entries(stored.config)) git(root, "config", key, value);
  write(root, ".gitattributes", stored.attributes);
  git(root, "add", "--renormalize", ".");
  git(root, "add", ".gitattributes");
  git(root, "commit", "-qm", "Protect the notes");
  await index(root);
  await sync(root);
  await cli(root, "accept-mtime", FIELD_NOTE);
  return brain;
}
const EXEMPT = `/${file} -filter -text -working-tree-encoding\n`;

for (const [how, stored] of Object.entries(STORED))
  test(`${how} over the checkpoint holds back acknowledgements, not notes`, async () => {
    const { root, remote } = await acknowledged(stored);
    const all = how.startsWith("a filter");
    const clean = all ? rot : (text: string) => text;
    for (const title of all ? ["Raft", "Oar"] : ["Raft"]) {
      write(root, `notes/${title}.md`, note(title));
      const { code, body } = await syncJson(root, "run");
      expect(code, body.reason).toBe(1);
      expect(body.reason).toContain(`checkpoint: Git would not store ${file} as written`);
      expect(body.checkpoint).toEqual({ operations: 1, boundary: "none", contentSynced: true });
      // Stored as its owner's filter makes it, never without.
      expect(git(remote, "show", `main:notes/${title}.md`)).toBe(clean(note(title)).trim());
      expect(git(root, "log", "--all", "--format=%H", "--", file)).toBe("");
      expect(existsSync(join(root, file))).toBe(false);
      expect(state(root).operations).toHaveLength(1);
    }
    appendFileSync(join(root, ".gitattributes"), EXEMPT);
    git(root, "commit", "-qam", "Exempt the checkpoint");
    await sync(root);
    expect(parseCheckpoint(remoteText(remote))).toEqual(state(root).operations);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

for (const published of [true, false])
  test(`a checkpoint already committed through a filter does not stop notes (published: ${published})`, async () => {
    const { root, remote } = await acknowledged(STORED["a filter for every file"]);
    const text = JSON.stringify({ version: 1, operations: state(root).operations }) + "\n";
    write(root, file, text);
    git(root, "add", file);
    git(root, "commit", "-qm", "Checkpoint by hand");
    if (published) git(root, "push", "-q", "origin", "main");
    for (const title of published ? ["Raft", "Oar"] : ["Oar"]) {
      write(root, `notes/${title}.md`, note(title));
      const { code, body } = await syncJson(root, "run");
      expect(code).toBe(1);
      expect(body.reason).toContain(file);
      expect(body.checkpoint.contentSynced).toBe(published ? true : undefined);
      expect(git(published ? remote : root, "show", `main:notes/${title}.md`)).toBe(
        rot(note(title)).trim(),
      );
      // Only what the owner committed, in the form their filter gave it.
      expect(git(root, "show", "HEAD:" + file)).toBe(rot(text).trim());
      expect(readFileSync(join(root, file), "utf8")).toBe(text);
    }
    appendFileSync(join(root, ".gitattributes"), EXEMPT);
    await sync(root);
    expect(remoteText(remote)).toBe(text.trim());
    expect(git(remote, "show", "main:notes/Oar.md")).toBe(rot(note("Oar")).trim());
  });

test("a filter set over a published checkpoint does not stop pulls that change it", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const { root, remote } = brain;
  git(root, "config", "filter.rot.clean", ROT);
  git(root, "config", "filter.rot.smudge", ROT);
  write(root, ".gitattributes", `${file} filter=rot\n`);
  git(root, "add", ".gitattributes");
  git(root, "commit", "-qm", "Protect the log");
  expect((await syncJson(root, "run")).body.checkpoint.contentSynced).toBe(true);
  expect(readFileSync(join(root, file), "utf8")).toBe(valid);

  // It passes what is not protected yet, so Git takes HEAD's version for an edit.
  git(root, "config", "filter.rot.smudge", "/bin/cat");
  const [operation] = parseCheckpoint(valid);
  let operations = parseCheckpoint(valid);
  const edited = JSON.stringify({ version: 1, operations }, null, 1);
  for (const [round, title] of ["Raft", "Oar"].entries()) {
    if (round) write(root, file, edited);
    git(peer, "pull", "-q", "--no-rebase", "--no-edit");
    const id = `00000000-0000-4000-8000-00000000000${round}`;
    operations = [{ ...operation!, id }, ...operations].sort((a, b) => (a.id < b.id ? -1 : 1));
    const text = JSON.stringify({ version: 1, operations }) + "\n";
    commitAndPush(peer, { [file]: text, [`notes/peer-${title}.md`]: note(title) }, title);
    write(root, `notes/${title}.md`, note(title));
    const { code, body } = await syncJson(root, "run");
    expect(code).toBe(1);
    expect(body.reason).toStartWith(`checkpoint: Git would not store ${file} as written`);
    expect(body.checkpoint.contentSynced).toBe(true);
    expect(git(remote, "show", `main:notes/${title}.md`)).toBe(note(title).trim());
    expect(readFileSync(join(root, `notes/peer-${title}.md`), "utf8")).toBe(note(title));
    expect(remoteText(remote)).toBe(text.trim());
    expect(readFileSync(join(root, file), "utf8")).toBe(round ? edited : text);
    expect(readdirSync(join(root, ".git")).filter((name) => name.startsWith("BRAIN_"))).toEqual([]);
  }
  write(root, ".gitattributes", EXEMPT);
  git(root, "commit", "-qam", "Exempt the log");
  await sync(root);
  expect(parseCheckpoint(remoteText(remote))).toEqual(operations);
  expect(git(root, "status", "--porcelain")).toBe("");
});

test("a pull that must merge the checkpoint waits, and undoes the merge, while a filter covers it", async () => {
  const brain = brainWithRemote();
  const { root, remote } = brain;
  const peer = clone(brain, "peer");
  const push = (attributes: string) => {
    write(peer, ".gitattributes", attributes);
    git(peer, "add", ".gitattributes");
    git(peer, "commit", "-qm", "Change what is protected");
    git(peer, "push", "-q", "origin", "main");
  };
  for (const at of [peer, root]) {
    await index(at);
    await cli(at, "accept-mtime", FIELD_NOTE);
    const text = JSON.stringify({ version: 1, operations: state(at).operations }) + "\n";
    write(at, file, text);
    git(at, "add", file);
    git(at, "commit", "-qm", "Log");
    for (const verb of ["clean", "smudge"]) git(at, "config", `filter.rot.${verb}`, ROT);
  }
  // The filter, and later its exemption, arrive with the commits to merge.
  push(`${file} filter=rot\n`);
  const published = remoteText(remote);
  for (const title of ["Raft", "Oar"]) {
    write(root, `notes/${title}.md`, note(title));
    const { code, body } = await syncJson(root, "run");
    expect(code).toBe(1);
    expect(body.reason).toContain(`pull: merge-failed — Git would not store ${file} as written`);
    expect(body.checkpoint.contentSynced).toBeUndefined();
    expect(git(root, "show", `HEAD:notes/${title}.md`)).toBe(note(title).trim());
    expect(existsSync(join(root, ".git/MERGE_HEAD"))).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(remoteText(remote)).toBe(published);
  }

  // A merge the owner began stays, with nothing written over its conflict.
  git(root, "config", "filter.rot.smudge", "/bin/cat");
  Bun.spawnSync(["git", "-C", root, "merge", "-q", "origin/main"]);
  const conflict = git(root, "ls-files", "-u", "--", file);
  expect(conflict).not.toBe("");
  const { body } = await syncJson(root, "run");
  expect(body.reason).toContain(`Git would not store ${file} as written`);
  expect(git(root, "ls-files", "-u", "--", file)).toBe(conflict);
  expect(readFileSync(join(root, file), "utf8")).toContain("<<<<<<<");
  git(root, "merge", "--abort");

  push(EXEMPT);
  const run = await sync(root);
  expect(run.checkpoint).toEqual({ operations: 2, boundary: "remote" });
  expect(parseCheckpoint(remoteText(remote))).toEqual(state(root).operations);
  expect(git(remote, "show", "main:notes/Oar.md")).toBe(note("Oar").trim());
});

test("a commit hook that formats the checkpoint does not stop sync", async () => {
  const brain = brainWithRemote();
  const { root, remote } = brain;
  await index(root);
  writeFileSync(
    join(root, ".git/hooks/pre-commit"),
    `#!/bin/sh\n[ -f ${file} ] || exit 0\n/usr/bin/sed -i 's/^{"version"/{ "version"/' ${file}\ngit add ${file}\n`,
    { mode: 0o755 },
  );
  for (const [round, args] of [[FIELD_NOTE], ["--revoke", FIELD_NOTE], []].entries()) {
    if (args.length) await cli(root, "accept-mtime", ...args);
    write(root, `notes/oar-${round}.md`, note(`Oar ${round}`));
    await sync(root);
    expect(remoteText(remote)).toStartWith('{ "version"');
    expect(parseCheckpoint(remoteText(remote))).toEqual(state(root).operations);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(remote, "ls-tree", "--name-only", "main", `notes/oar-${round}.md`)).not.toBe("");
  }
  const head = git(root, "rev-parse", "HEAD");
  await sync(root);
  expect(git(root, "rev-parse", "HEAD")).toBe(head);
});

// ---- F50: an edit of the mode alone ---------------------------------------

const modeAt = (root: string, revision: string) =>
  git(root, "ls-tree", revision, "--", file).split(" ")[0];

for (const staged of [false, true])
  test(`a changed mode of the checkpoint is published like that of a note (staged: ${staged})`, async () => {
    const { brain, peer, valid } = await revokedHistory();
    const { root, remote } = brain;
    for (const [mode, bits] of [
      ["100755", 0o755],
      ["100644", 0o644],
    ] as const) {
      chmodSync(join(root, file), bits);
      if (staged) git(root, "add", file);
      write(root, `notes/raft-${mode}.md`, note("Raft"));
      const run = await sync(root);
      expect(run.checkpoint).toEqual({ operations: 2, boundary: "remote" });
      expect(modeAt(remote, "main")).toBe(mode);
      expect(remoteText(remote)).toBe(valid.trim());
      expect(git(root, "status", "--porcelain")).toBe("");
      const head = git(root, "rev-parse", "HEAD");
      await sync(root);
      expect(git(root, "rev-parse", "HEAD")).toBe(head);
    }
    git(peer, "pull", "-q", "--ff-only");
    expect(readFileSync(join(peer, file), "utf8")).toBe(valid);
  });

for (const how of ["Git ignores modes", "a hook refuses it"])
  test(`a changed mode that cannot be committed does not hold back notes (${how})`, async () => {
    const { brain, valid } = await revokedHistory();
    const { root, remote } = brain;
    if (how === "Git ignores modes") {
      git(root, "config", "core.fileMode", "false");
      git(root, "update-index", "--chmod=+x", file);
    } else {
      chmodSync(join(root, file), 0o755);
      writeFileSync(
        join(root, ".git/hooks/pre-commit"),
        `#!/bin/sh\ngit diff --cached --quiet -- ${file}\n`,
        { mode: 0o755 },
      );
    }
    const index = git(root, "ls-files", "-s", file);
    for (const title of ["Raft", "Oar"]) {
      write(root, `notes/${title}.md`, note(title));
      const { code, body } = await syncJson(root, "run");
      expect(code, body.reason).toBe(1);
      expect(body.reason).toContain(
        `checkpoint: Cannot commit the changed mode or format of ${file}`,
      );
      expect(body.checkpoint).toEqual({ operations: 2, boundary: "remote", contentSynced: true });
      expect(git(remote, "show", `main:notes/${title}.md`)).toBe(note(title).trim());
    }
    expect(git(root, "ls-files", "-s", file)).toBe(index);
    expect(remoteText(remote)).toBe(valid.trim());
  });

// ---- F51: a commit hook that refuses only the checkpoint ------------------

for (const how of ["refuses", "leaves out"])
  test(`a commit hook that ${how} the checkpoint holds back acknowledgements, not notes`, async () => {
    const brain = brainWithRemote();
    const { root, remote } = brain;
    const peer = otherClone(brain);
    await index(root);
    const hook = join(root, ".git/hooks/pre-commit");
    writeFileSync(
      hook,
      how === "refuses"
        ? `#!/bin/sh\ngit diff --cached --quiet -- ${file} || { echo "no rope" >&2; exit 1; }\n`
        : `#!/bin/sh\ngit rm --cached -q --ignore-unmatch -- ${file}\n`,
      { mode: 0o755 },
    );
    await cli(root, "accept-mtime", FIELD_NOTE);
    for (const title of ["Raft", "Oar"]) {
      git(peer, "pull", "-q", "--ff-only");
      commitAndPush(peer, { [`notes/peer-${title}.md`]: note(title) }, title);
      write(root, `notes/${title}.md`, note(title));
      const { code, body } = await syncJson(root, "run");
      expect(code, body.reason).toBe(1);
      expect(body.reason).toStartWith("checkpoint: ");
      expect(body.reason).toContain(how === "refuses" ? "no rope" : "did not persist");
      expect(body.checkpoint).toEqual({ operations: 1, boundary: "none", contentSynced: true });
      expect(git(remote, "show", `main:notes/${title}.md`)).toBe(note(title).trim());
      expect(existsSync(join(root, `notes/peer-${title}.md`))).toBe(true);
      expect(git(root, "status", "--porcelain")).toBe("");
    }
    rmSync(hook);
    await sync(root);
    expect(parseCheckpoint(remoteText(remote))).toEqual(state(root).operations);
  });

test("a refused repair of main holds the push, and nothing before it", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const { root, remote } = brain;
  write(root, file, stale);
  git(root, "commit", "-qam", "Drop the revocation");
  const hook = join(root, ".git/hooks/pre-commit");
  writeFileSync(hook, `#!/bin/sh\ngit diff --cached --quiet -- ${file}\n`, { mode: 0o755 });
  write(root, "notes/raft.md", note("Raft"));
  const published = git(remote, "rev-parse", "main");
  const { code, body } = await syncJson(root, "run");
  expect(code).toBe(1);
  expect(body.reason).toContain("Checkpoint commit failed");
  expect(body.checkpoint.contentSynced).toBeUndefined();
  expect(git(root, "show", "HEAD:notes/raft.md")).toBe(note("Raft").trim());
  expect((await syncJson(root, "push")).code).toBe(1);
  expect(git(remote, "rev-parse", "main")).toBe(published);
  expect(git(peer, "rev-parse", "HEAD")).toBe(published);
  rmSync(hook);
  await sync(root);
  expect(remoteText(remote)).toBe(valid.trim());
});

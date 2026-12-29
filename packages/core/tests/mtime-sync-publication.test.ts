/** What reaches the remote, in which shape, and at what cost. */
import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { commitDerivedCaches } from "../src/cli/commands/sync";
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

  const [operation] = state(root).operations;
  const added = { ...operation!, id: "00000000-0000-4000-8000-000000000001" };
  write(
    root,
    file,
    JSON.stringify({ version: 1, operations: [added, ...state(root).operations] }) + "\n",
  );
  expect((await syncJson(root, "commit")).code).toBe(0);
  // Without the hook too, a new mode is no reason to undo its format.
  rmSync(join(root, ".git/hooks/pre-commit"));
  chmodSync(join(root, file), 0o755);
  await sync(root);
  expect(modeAt(remote, "main")).toBe("100755");
  expect(remoteText(remote)).toStartWith('{ "version"');
  expect(parseCheckpoint(remoteText(remote))).toHaveLength(3);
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

const strippers = {
  refuses: `git diff --cached --quiet -- ${file} || { echo "no rope" >&2; exit 1; }`,
  unstages: `git reset -q -- ${file}`,
  removes: `git rm --cached -q --ignore-unmatch -- ${file}`,
  empties: `id=$(echo '{"version":1,"operations":[]}' | git hash-object -w --stdin)
git ls-files --error-unmatch -- ${file} >/dev/null 2>&1 || exit 0
git update-index --add --cacheinfo 100644,$id,${file}`,
};
const commitHook = (root: string, script: string, name = "pre-commit") => {
  const path = join(root, ".git/hooks", name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return () => rmSync(path);
};
const count = (root: string, range: string) => Number(git(root, "rev-list", "--count", range));
const heads = (root: string, remote: string) => {
  const head = git(root, "rev-parse", "HEAD");
  expect(git(remote, "rev-parse", "main")).toBe(head);
  return head;
};
const emptyCommits = (root: string, range: string) =>
  git(root, "rev-list", "--no-merges", range)
    .split("\n")
    .filter((id) => id && !git(root, "diff-tree", "--root", "--no-commit-id", "-r", id));

for (const [how, script] of Object.entries(strippers))
  for (const published of [false, true])
    test(`a commit hook that ${how} the checkpoint holds back acknowledgements, not notes (published: ${published})`, async () => {
      const shared = published ? await revokedHistory() : null;
      const brain = shared?.brain ?? brainWithRemote();
      const { root, remote } = brain;
      const peer = shared?.peer ?? otherClone(brain);
      if (!published) {
        await index(root);
        await sync(root);
      }
      const held = shared?.valid ?? null;
      const unhook = commitHook(root, script);
      await cli(root, "accept-mtime", other);
      const recorded = state(root).operations;
      const run = async () => {
        const { code, body } = await syncJson(root, "run");
        expect(code, body.reason).toBe(1);
        expect(body.reason).toStartWith("checkpoint: ");
        expect(body.reason).toContain(how === "refuses" ? "no rope" : "did not persist");
        expect(body.checkpoint).toEqual({
          operations: recorded.length,
          boundary: "none",
          contentSynced: true,
        });
        const text = existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : null;
        expect(text).toBe(held);
        expect(git(root, "status", "--porcelain")).toBe("");
        expect(git(root, "ls-files", "--", file)).toBe(held ? file : "");
        expect(git(remote, "ls-tree", "--name-only", "main", "--", file)).toBe(held ? file : "");
        if (held) expect(remoteText(remote)).toBe(held.trim());
        return heads(root, remote);
      };
      for (const title of ["Raft", "Oar"]) {
        git(peer, "pull", "-q", "--ff-only");
        const before = git(peer, "rev-parse", "HEAD");
        commitAndPush(peer, { [`notes/peer-${title}.md`]: note(title) }, title);
        write(root, `notes/${title}.md`, note(title));
        const head = await run();
        expect(git(remote, "show", `main:notes/${title}.md`)).toBe(note(title).trim());
        expect(existsSync(join(root, `notes/peer-${title}.md`))).toBe(true);
        // One commit of each clone, and no more when nothing else changed.
        expect(count(root, `${before}..HEAD`)).toBe(2);
        expect(await run()).toBe(head);
      }
      expect(state(root).operations).toEqual(recorded);
      unhook();
      const before = heads(root, remote);
      await sync(root);
      heads(root, remote);
      expect(count(root, `${before}..HEAD`)).toBe(1);
      expect(parseCheckpoint(remoteText(remote))).toEqual(recorded);
      expect(await sync(root).then(() => count(root, `${before}..HEAD`))).toBe(1);
    });

for (const [when, hooks] of [
  ["sync commits the merge", ["pre-commit"]],
  ["Git commits the merge", ["pre-commit", "pre-merge-commit"]],
] as const)
  test(`a hook cannot take what both clones committed out of a merge (${when})`, async () => {
    const { brain, peer, valid } = await revokedHistory();
    const { root, remote } = brain;
    write(root, "brain.config.ts", "export default { sync: { pull: 'merge' } };\n");
    commitAndPush(
      root,
      { "brain.config.ts": "export default { sync: { pull: 'merge' } };\n" },
      "Merge",
    );
    git(peer, "pull", "-q", "--ff-only");
    const both = when === "sync commits the merge";
    const theirs = {
      ...parseCheckpoint(valid)[0]!,
      id: crypto.randomUUID(),
      kind: "revoke" as const,
      observed: [],
      path: "me/identity.md",
    };
    const grown =
      JSON.stringify({ version: 1, operations: [...parseCheckpoint(valid), theirs] }) + "\n";
    commitAndPush(peer, { [file]: grown }, "Revoke another");
    const mine = { ...theirs, id: crypto.randomUUID(), path: other };
    if (both) {
      const own = { version: 1, operations: [...parseCheckpoint(valid), mine] };
      write(root, file, JSON.stringify(own) + "\n");
      git(root, "commit", "-qam", "Revoke one here");
    }
    write(root, "notes/raft.md", note("Raft"));
    git(root, "add", "notes/raft.md");
    git(root, "commit", "-qm", "Describe the raft");
    for (const name of hooks) commitHook(root, strippers.removes, name);
    const { body } = await syncJson(root, "run");
    expect(body.steps.pull[0].status).toBe("merged");
    heads(root, remote);
    const ids = parseCheckpoint(remoteText(remote)).map((op) => op.id);
    const all = [...parseCheckpoint(valid), theirs, ...(both ? [mine] : [])].map((op) => op.id);
    expect(ids.sort()).toEqual(all.sort());
    expect(git(remote, "show", "main:notes/raft.md")).toBe(note("Raft").trim());
    expect(git(root, "show", "-s", "--format=%P", "main").split(" ")).toHaveLength(2);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

test("keeping the checkpoint changes nothing else a hook did, nor staged work", async () => {
  const { brain, valid } = await revokedHistory();
  const { root, remote } = brain;
  commitHook(root, `${strippers.removes}\necho hoisted > sail.txt\ngit add sail.txt`);
  commitHook(root, 'echo "Crew: Eurylochus" >> "$1"', "commit-msg");
  git(root, "config", "user.name", "Odysseus");
  write(root, "notes/draft.md", note("Draft"));
  git(root, "add", "notes/draft.md");
  write(root, "notes/raft.md", note("Raft"));
  const plan = {
    commits: [
      {
        domains: ["notes"],
        files: [{ path: "notes/raft.md", status: "A" }],
        subject: "Describe the raft",
        body: "",
      },
    ],
  };
  const from = git(root, "rev-parse", "HEAD");
  const path = join(root, ".git/plan.json");
  writeFileSync(path, JSON.stringify(plan));
  const { code, body } = await syncJson(root, "commit", "--plan-file", path);
  expect(code, JSON.stringify(body)).toBe(0);
  expect(body.commits[0].sha).toBe(git(root, "rev-parse", "HEAD"));
  expect(git(root, "rev-parse", "HEAD^")).toBe(from);
  expect(git(root, "diff", "--name-status", "HEAD^", "HEAD")).toBe("A\tnotes/raft.md\nA\tsail.txt");
  expect(git(root, "show", "-s", "--format=%an|%B")).toBe(
    "Odysseus|Describe the raft\nCrew: Eurylochus",
  );
  expect(git(root, "diff", "--cached", "--name-only", "--", "notes")).toBe("notes/draft.md");
  expect((await syncJson(root, "push")).code).toBe(0);
  expect(remoteText(remote)).toBe(valid.trim());
});

test("a hook cannot take the checkpoint out of the commits of ignore rules and caches", async () => {
  const { brain, valid } = await revokedHistory();
  const { root, remote } = brain;
  commitHook(root, strippers.removes);
  write(root, "notes/.DS_Store", "wax\n");
  const from = git(root, "rev-parse", "HEAD");
  await sync(root);
  expect(git(root, "diff", "--name-only", from, heads(root, remote))).toBe(".gitignore");
  const cache = ".brain-cache/contexts.jsonl";
  write(root, cache, '{"k":"raft","v":"Built on Ogygia."}\n');
  expect(commitDerivedCaches(root, [cache], "main")).toContain("committed + pushed");
  expect(git(root, "diff", "--name-only", "HEAD^", heads(root, remote))).toBe(cache);
  expect(remoteText(remote)).toBe(valid.trim());
});

test("a hook that takes the checkpoint out does not stand for the owner's own removal", async () => {
  const { brain, valid } = await revokedHistory();
  const { root, remote } = brain;
  commitHook(root, strippers.removes);
  // An ignore rule alone does not end sharing.
  appendFileSync(join(root, ".gitignore"), `/${file}\n`);
  await sync(root);
  heads(root, remote);
  expect(remoteText(remote)).toBe(valid.trim());
  git(root, "rm", "--cached", "-q", "--", file);
  git(root, "commit", "-qm", "Keep the log at home");
  write(root, "notes/raft.md", note("Raft"));
  await sync(root);
  heads(root, remote);
  expect(git(remote, "ls-tree", "main", "--", file)).toBe("");
});

test("a hook that takes only part of the checkpoint leaves no commit behind", async () => {
  const { brain, stale, valid } = await revokedHistory();
  const { root, remote } = brain;
  writeFileSync(join(root, ".git/stale"), stale);
  commitHook(root, `git update-index --cacheinfo 100644,$(git hash-object -w .git/stale),${file}`);
  write(root, "notes/raft.md", note("Raft"));
  const before = git(root, "rev-parse", "HEAD");
  await sync(root);
  heads(root, remote);
  expect(count(root, `${before}..HEAD`)).toBe(1);
  expect(remoteText(remote)).toBe(valid.trim());
});

test("a hook that formats only what it commits, or undoes a mode, adds no commit per sync", async () => {
  const { brain, valid } = await revokedHistory();
  const { root, remote } = brain;
  const unhook = commitHook(
    root,
    `id=$(git show :${file} | sed 's/,/, /g' | git hash-object -w --stdin)
git update-index --cacheinfo 100644,$id,${file}`,
  );
  await cli(root, "accept-mtime", other);
  const before = git(root, "rev-parse", "HEAD");
  await sync(root);
  expect(count(root, `${before}..HEAD`)).toBe(1);
  const published = remoteText(remote);
  expect(published).not.toBe(valid.trim());
  expect(readFileSync(join(root, file), "utf8").trim()).toBe(published);
  // A new layout of the owner that the hook formats back.
  write(root, file, JSON.stringify(JSON.parse(published), null, 1) + "\n");
  await sync(root);
  expect(heads(root, remote)).toBe(git(root, "rev-parse", "HEAD"));
  expect(count(root, `${before}..HEAD`)).toBe(1);
  expect(git(root, "status", "--porcelain")).toBe("");
  unhook();
  commitHook(root, `git update-index --chmod=-x ${file}`);
  chmodSync(join(root, file), 0o755);
  for (const title of ["Raft", "Oar"]) {
    write(root, `notes/${title}.md`, note(title));
    const { code, body } = await syncJson(root, "run");
    expect(code).toBe(1);
    expect(body.reason).toContain("Cannot commit the changed mode");
    expect(body.checkpoint.contentSynced).toBe(true);
    heads(root, remote);
  }
  expect(count(root, `${before}..HEAD`)).toBe(3);
  expect(emptyCommits(root, `${before}..HEAD`)).toEqual([]);
  expect(readFileSync(join(root, file), "utf8").trim()).toBe(published);
});

test("a repair of main that a hook takes out again holds the push, and adds no commit", async () => {
  const { brain, stale, valid } = await revokedHistory();
  const { root, remote } = brain;
  write(root, file, stale);
  git(root, "commit", "-qam", "Drop the revocation");
  const unhook = commitHook(root, strippers.unstages);
  const [head, published] = [git(root, "rev-parse", "HEAD"), git(remote, "rev-parse", "main")];
  for (let round = 0; round < 2; round++) {
    expect((await syncJson(root, "run")).code).toBe(1);
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
    expect(git(remote, "rev-parse", "main")).toBe(published);
  }
  unhook();
  await sync(root);
  heads(root, remote);
  expect(count(root, `${head}..HEAD`)).toBe(1);
  expect(remoteText(remote)).toBe(valid.trim());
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

// ---- F55: a correction that leaves no operation ----------------------------

const none = '{"version":1,"operations":[]}\n';
const correct = (root: string, how: string) =>
  how === "deleted" ? rmSync(join(root, file)) : write(root, file, none);

for (const published of [true, false])
  for (const how of ["deleted", "emptied"])
    test(`an invalid first checkpoint that the owner ${how} is corrected (published: ${published})`, async () => {
      const brain = brainWithRemote();
      const { root, remote } = brain;
      const peer = otherClone(brain);
      write(root, file, "{mast\n");
      git(root, "add", "-f", file);
      git(root, "commit", "-qm", "Add a damaged log");
      if (published) git(root, "push", "-q", "origin", "main");
      const before = git(root, "rev-parse", "HEAD");
      if (published) git(peer, "pull", "-q", "--ff-only");
      commitAndPush(peer, { "notes/oar.md": note("Oar") }, "Describe an oar");
      write(root, "notes/raft.md", note("Raft"));
      correct(root, how);
      await sync(root);
      const head = heads(root, remote);
      expect(remoteText(remote)).toBe(none.trim());
      expect(git(remote, "show", "main:notes/raft.md")).toBe(note("Raft").trim());
      expect(existsSync(join(root, "notes/oar.md"))).toBe(true);
      // The oar, the raft and the correction, after the damaged log.
      expect(count(root, `${before}~1..HEAD`)).toBe(4);
      expect(git(root, "status", "--porcelain")).toBe("");
      await sync(root);
      expect(heads(root, remote)).toBe(head);
    });

const replacers = {
  ...strippers,
  replaces: `id=$(git hash-object -w .git/other)
git ls-files --error-unmatch -- ${file} >/dev/null 2>&1 || exit 0
git update-index --add --cacheinfo 100644,$id,${file}`,
};
for (const [how, script] of Object.entries(replacers))
  test(`a commit hook that ${how} an invalid checkpoint cannot stand for its correction`, async () => {
    const { brain, stale } = await revokedHistory();
    const { root, remote } = brain;
    commitAndPush(root, { [file]: "{mast\n" }, "Damage the log");
    writeFileSync(join(root, ".git/other"), stale);
    const unhook = commitHook(root, script);
    const before = heads(root, remote);
    for (const [round, corrected] of [false, false, true, true].entries()) {
      if (corrected) rmSync(join(root, file), { force: true });
      write(root, `notes/raft-${round}.md`, note(`Raft ${round}`));
      const { code, body } = await syncJson(root, "run");
      expect(code, body.reason).toBe(1);
      expect(body.reason).toContain("checkpoint: ");
      expect(body.checkpoint.contentSynced).toBe(true);
      expect(heads(root, remote)).toBe(git(root, "rev-parse", "HEAD"));
      expect(remoteText(remote)).toBe("{mast");
      expect(count(root, `${before}..HEAD`)).toBe(round + 1);
      expect(existsSync(join(root, file))).toBe(!corrected);
    }
    unhook();
    await sync(root);
    heads(root, remote);
    // The history still has what the damage hid.
    expect(
      parseCheckpoint(remoteText(remote))
        .map((op) => op.kind)
        .sort(),
    ).toEqual(["accept", "revoke"]);
  });

for (const how of ["removes", "empties", "replaces"] as const)
  test(`a hook that ${how} an invalid checkpoint in a merge cannot stand for its correction`, async () => {
    const { brain, peer, stale } = await revokedHistory();
    const { root, remote } = brain;
    commitAndPush(root, { [file]: "{mast\n", "notes/raft.md": note("Raft") }, "Damage the log");
    writeFileSync(join(root, ".git/other"), stale);
    git(peer, "pull", "-q", "--ff-only");
    commitAndPush(peer, { "notes/raft.md": note("Their raft") }, "Rename it");
    write(root, "notes/raft.md", note("Our raft"));
    git(root, "commit", "-qam", "Rename it here");
    const unhook = commitHook(root, replacers[how]);
    for (let round = 0; round < 2; round++) {
      const { code, body } = await syncJson(root, "run");
      expect(code, body.reason).toBe(1);
      expect(body.reason).toContain("checkpoint: Invalid");
      expect(body.checkpoint.contentSynced).toBe(true);
      heads(root, remote);
      expect(merges(root)).toBe("1");
      expect(remoteText(remote)).toBe("{mast");
      expect(git(remote, "show", "main:notes/raft.md")).toBe(note("Our raft").trim());
      expect(git(root, "status", "--porcelain")).toBe("");
    }
    unhook();
    rmSync(join(root, file));
    await sync(root);
    heads(root, remote);
    expect(parseCheckpoint(remoteText(remote))).toHaveLength(2);
  });

test("a correction staged in a merge is not committed past the hook that refused it", async () => {
  const { brain, peer, valid } = await revokedHistory();
  const { root, remote } = brain;
  // The same damage in both clones, so the merge brings the file in.
  commitAndPush(peer, { [file]: "{mast\n" }, "Damage the log");
  write(root, file, "{mast\n");
  git(root, "commit", "-qam", "Damage the log here");
  git(root, "fetch", "-q");
  git(root, "merge", "-q", "--no-ff", "--no-commit", "origin/main");
  write(root, file, valid);
  git(root, "add", file);
  const unhook = commitHook(root, strippers.removes);
  const { body } = await syncJson(root, "conclude");
  expect(body.outcome, JSON.stringify(body)).toBe("committed");
  const merged = git(root, "rev-parse", "HEAD");
  expect(git(root, "ls-tree", "HEAD", "--", file)).toBe("");
  // Without it main lacks what its history holds, so nothing is pushed.
  expect((await syncJson(root, "run")).code).toBe(1);
  expect(git(root, "rev-parse", "HEAD")).toBe(merged);
  expect(remoteText(remote)).toBe("{mast");
  expect(readFileSync(join(root, file), "utf8")).toBe(valid);
  unhook();
  await sync(root);
  heads(root, remote);
  expect(remoteText(remote)).toBe(valid.trim());
});

test("a correction that leaves no operation passes a merge, also past a hook", async () => {
  const brain = brainWithRemote();
  const { root, remote } = brain;
  write(root, file, "{mast\n");
  git(root, "add", "-f", file);
  commitAndPush(root, { "notes/raft.md": note("Raft") }, "Add a damaged log");
  const peer = clone(brain, "third");
  commitAndPush(peer, { [file]: none, "notes/raft.md": note("Their raft") }, "Correct it");
  write(root, "notes/raft.md", note("Our raft"));
  git(root, "commit", "-qam", "Rename it here");
  commitHook(root, strippers.removes);
  const run = await sync(root);
  expect(run.steps.conclude[0]!.outcome).toBe("committed");
  const head = heads(root, remote);
  expect(remoteText(remote)).toBe(none.trim());
  expect(git(root, "status", "--porcelain")).toBe("");
  await sync(root);
  expect(heads(root, remote)).toBe(head);
});

// ---- F52: the form Git gives a checkpoint on checkout ---------------------

for (const how of ["a filter for every file", "another encoding"] as const)
  for (const arrival of ["a pull", "a clone"])
    test(`what Git itself wrote is no edit, before and after the exemption (${how}, ${arrival})`, async () => {
      const { brain, valid } = await revokedHistory();
      const { remote } = brain;
      const stored = {
        ...STORED[how],
        attributes: `${file} ${how === "another encoding" ? "working-tree-encoding=UTF-16LE" : "filter=rot"}\n`,
      };
      let root = brain.root;
      for (const [key, value] of Object.entries(stored.config)) git(root, "config", key, value);
      write(root, ".gitattributes", stored.attributes);
      git(root, "add", ".gitattributes");
      git(root, "commit", "-qm", "Protect the log");
      git(root, "push", "-q", "origin", "main");
      root = clone(brain, "third");
      for (const [key, value] of Object.entries(stored.config)) git(root, "config", key, value);
      rmSync(join(root, file));
      git(root, "checkout", "-q", "--", file);
      if (arrival === "a pull") {
        // The version Git writes is one that a pull brought.
        const [operation] = parseCheckpoint(valid);
        const added = { ...operation!, id: "00000000-0000-4000-8000-000000000001" };
        const operations = [added, ...parseCheckpoint(valid)];
        const text = JSON.stringify({ version: 1, operations }) + "\n";
        write(brain.root, ".gitattributes", EXEMPT);
        write(brain.root, file, text);
        git(brain.root, "add", file);
        write(brain.root, ".gitattributes", stored.attributes);
        git(brain.root, "commit", "-qm", "Accept it again");
        git(brain.root, "push", "-q", "origin", "main");
        git(root, "pull", "-q", "--ff-only");
      }
      const written = readFileSync(join(root, file));
      expect(written.toString()).not.toStartWith('{"version"');
      const published = remoteText(remote);
      await index(root);
      write(root, "notes/raft.md", note("Raft"));
      // Nothing to publish, so nothing to refuse.
      const idle = await sync(root);
      expect(idle.checkpoint?.boundary).toBe("remote");
      await cli(root, "accept-mtime", other);
      write(root, "notes/oar.md", note("Oar"));
      const { code, body } = await syncJson(root, "run");
      expect(code).toBe(1);
      expect(body.reason).toStartWith(`checkpoint: Git would not store ${file} as written`);
      expect(body.checkpoint.contentSynced).toBe(true);
      expect(git(remote, "show", "main:notes/oar.md")).toBe(note("Oar").trim());
      expect(remoteText(remote)).toBe(published);
      expect(readFileSync(join(root, file))).toEqual(written);

      write(root, ".gitattributes", EXEMPT);
      if (arrival === "a clone") {
        // `git commit -a` takes the converted file along once Git looks at it.
        utimesSync(join(root, file), 0, 0);
        git(root, "commit", "-qam", "Exempt the log");
        expect(git(root, "show", "HEAD:" + file)).not.toStartWith('{"version"');
      } else git(root, "commit", "-qm", "Exempt the log", ".gitattributes");
      await sync(root);
      expect(parseCheckpoint(remoteText(remote))).toEqual(state(root).operations);
      expect(remoteText(remote)).not.toBe(published);
      expect(readFileSync(join(root, file), "utf8").trim()).toBe(remoteText(remote));
      expect(git(root, "status", "--porcelain")).toBe("");
    });

test("an exemption that a pull brings leaves nothing of the earlier form behind", async () => {
  const { brain, peer, stale, valid } = await revokedHistory();
  const push = (path: string, text: string) => {
    write(peer, path, text);
    git(peer, "add", path);
    git(peer, "commit", "-qm", "Tend the log");
    git(peer, "push", "-q", "origin", "main");
  };
  const converted = (root: string) =>
    Buffer.from(git(root, "show", "HEAD:" + file) + "\n", "utf16le");
  const [operation] = parseCheckpoint(stale);
  const grown = (id: number, from: string) => {
    const added = { ...operation!, id: `00000000-0000-4000-8000-00000000000${id}` };
    const operations = [added, ...parseCheckpoint(from)];
    return JSON.stringify({ version: 1, operations }) + "\n";
  };
  const attributes = `${file} working-tree-encoding=UTF-16LE\n`;
  push(".gitattributes", attributes);
  const [idle, moved, merged] = ["idle", "moved", "merged"].map((name) => clone(brain, name));
  for (const root of [idle!, moved!, merged!])
    expect(readFileSync(join(root, file))).toEqual(converted(root));
  // This clone's own commit omits the revocation, so its pull must merge.
  write(merged!, ".gitattributes", EXEMPT);
  write(merged!, file, stale);
  git(merged!, "add", file);
  write(merged!, ".gitattributes", attributes);
  git(merged!, "commit", "-qm", "Omit the revocation");
  rmSync(join(merged!, file));
  git(merged!, "checkout", "-q", "--", file);
  const form = converted(merged!);
  expect(readFileSync(join(merged!, file))).toEqual(form);
  // So old that Git has no reason to compare it again.
  utimesSync(join(idle!, file), 0, 0);
  git(idle!, "status");

  push(".gitattributes", EXEMPT);
  for (const root of [idle!, moved!, merged!]) {
    const { code, body } = await syncJson(root, "pull");
    expect(code, body.reason).toBe(0);
    expect(body.reason).toBeUndefined();
  }
  expect(readFileSync(join(merged!, file), "utf8")).toBe(valid);
  // Nothing to publish, and Git itself does not look at the file again.
  await sync(idle!);
  expect(readFileSync(join(idle!, file), "utf8")).toBe(valid);

  // Git would not pull over it, and it is not set aside as an edit.
  for (const [path, text, checkpoint] of [
    ["notes/raft.md", note("Raft"), valid],
    [file, grown(1, valid), grown(1, valid)],
  ] as const) {
    writeFileSync(join(moved!, file), Buffer.from(valid, "utf16le"));
    push(path, text);
    const { code, body } = await syncJson(moved!, "pull");
    expect(code, body.reason).toBe(0);
    expect(readFileSync(join(moved!, file), "utf8")).toBe(checkpoint);
    expect(git(moved!, "status", "--porcelain")).toBe("");
  }
  expect(readdirSync(join(moved!, ".git")).filter((name) => name.startsWith("BRAIN_"))).toEqual([]);
});

test("a conversion set only in this clone is no edit either", async () => {
  const { brain, valid } = await revokedHistory();
  const { root, remote } = brain;
  writeFileSync(join(root, ".git/info/attributes"), `${file} working-tree-encoding=UTF-16LE\n`);
  rmSync(join(root, file));
  git(root, "checkout", "-q", "--", file);
  expect(readFileSync(join(root, file))).toEqual(Buffer.from(valid, "utf16le"));
  await sync(root);
  expect(remoteText(remote)).toBe(valid.trim());
});

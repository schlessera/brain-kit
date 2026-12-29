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

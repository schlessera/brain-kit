/**
 * Keep in brain (#5704): `POST /api/files/keep` over real files, the real
 * change journal, the writer gate and the real core CLI for indexing and
 * pruning. Every assertion reads the actual bytes on disk. Odysseus's world:
 * the raft brief Calypso asked for, built in scratch and kept in the brain.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import {
  PROTECTED_TIER_A,
  PROTECTED_TIER_B,
} from "@schlessera/brain-common/internal/protected-paths";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner";
import { initBrainRepo } from "../../core/tests/git-fixture";
import type { AppEnv } from "../src/app-env.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal, resolvePrincipal, type Principal } from "../src/db/principals.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import {
  createScratchKeep,
  SCRATCH_KEEP_MAX_BYTES,
  type ScratchKeepRequest,
} from "../src/brain/scratch-keep.js";
import { googlePrincipalKind } from "../src/google/authority.js";
import { createScratchKeepRoutes } from "../src/routes/scratch-keep.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const cliEnv = (cwd: string) => ({ HOME: cwd, BRAIN_ROOT: cwd, GIT_CONFIG_NOSYSTEM: "1" });

const BRIEF = ".brain/scratch/2026-07-12/raft-brief.html";
const BRIEF_HTML =
  "<!doctype html><title>Raft for Calypso</title><h1>The raft</h1><p>Twenty logs, bronze axe, four days.</p>\n";
const PLAN = ".brain/scratch/2026-07-12/raft-plan.png";
// A real PNG header and bytes that are not valid UTF-8, so a text path would corrupt them.
const PLAN_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x00, 0x01,
]);
const NOTES = ".brain/scratch/2026-07-12/raft-notes.md";
const NOTES_MD =
  "---\ntype: note\ntitle: Raft notes for Calypso\n---\n\n# Raft notes\n\nOgygia cedar, lashed with rope Calypso brought.\n";

function put(root: string, path: string, data: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), data);
}

const clean: Array<() => Promise<void> | void> = [];
const cleanAtEnd: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of clean.splice(0).reverse()) await fn();
});
const before = { log: console.log, error: console.error, brainRoot: process.env.BRAIN_ROOT };
afterAll(async () => {
  for (const fn of cleanAtEnd.splice(0).reverse()) await fn();
  expect({ log: console.log, error: console.error, brainRoot: process.env.BRAIN_ROOT }).toEqual(
    before,
  );
});

async function setup(
  options: {
    protect?: string[];
    realPolicy?: boolean;
    gateWaitMs?: number;
    shared?: boolean;
    index?: () => Promise<void>;
    indexWaitMs?: number;
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "brain-scratch-keep-"));
  const root = join(directory, "brain");
  mkdirSync(root);
  put(root, ".gitignore", ".brain/\n.brain-index/\n.bun/\n*.draft.html\n");
  put(root, "brain.config.json", "{}\n");
  put(root, "places/ithaca.md", "# Ithaca\n");
  initBrainRepo(root);
  put(root, BRIEF, BRIEF_HTML);
  put(root, PLAN, PLAN_PNG);
  put(root, NOTES, NOTES_MD);

  const dbPath = join(directory, "ui.sqlite"),
    db = createUiDb(dbPath),
    native = createNativeJournalFixture(root, directory);
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: root,
    dbPath,
    objectsRoot: join(directory, "objects"),
  });
  await journal.ready;
  const gate = createWriterGate(db, root, { pollMs: 1 });
  const indexed: string[] = [];
  const keep = createScratchKeep({
    brainPath: root,
    journal,
    gate,
    lock: createKeyedLock(),
    // `realPolicy` reads the brain's own governance policy, as the server does.
    ...(options.realPolicy ? {} : { protect: () => options.protect ?? [] }),
    // The real index (#5704 acceptance): the core CLI in this process, keyless.
    index:
      options.index ??
      (async () => {
        const r = await runCliInProcess(root, ["index", "--json"], cliEnv(root));
        if (r.code !== 0) throw new Error(`brain index exited ${r.code}: ${r.stderr}`);
        indexed.push("index");
      }),
    ...(options.gateWaitMs ? { gateWaitMs: options.gateWaitMs } : {}),
    ...(options.indexWaitMs ? { indexWaitMs: options.indexWaitMs } : {}),
  });
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 86400,
  });
  const agent = createPrincipal(db, {
    authMethod: "delegated",
    label: "Herald",
    ttlSeconds: 86400,
    createdBy: owner.id,
  });
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const id = c.req.header("x-test-principal");
    const principal = id ? resolvePrincipal(db, id) : null;
    if (principal) c.set("principal", principal);
    await next();
  });
  app.route(
    "/api",
    createScratchKeepRoutes({
      keep,
      // The host's owner rule `createApp` passes (`googleOwner`), in password mode.
      hostOwner: (p: Principal) =>
        googlePrincipalKind(resolvePrincipal(db, p.id), "password", Date.now()) === "owner",
    }),
  );
  (options.shared ? cleanAtEnd : clean).push(async () => {
    await journal.close();
    await native.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const post = (body: unknown, principal: string | null = owner.id) =>
    app.request("/api/files/keep", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(principal ? { "x-test-principal": principal } : {}),
      },
      body: JSON.stringify(body),
    });
  const keepAs = async (request: ScratchKeepRequest, principal: string | null = owner.id) => {
    const response = await post(request, principal);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const changes = (path: string) =>
    db
      .query<
        { turn_id: string; path: string; before_json: string | null; after_json: string | null },
        [string]
      >(
        "SELECT turn_id, path, before_json, after_json FROM turn_journal_changes WHERE path = ? ORDER BY sequence",
      )
      .all(path);
  const turn = (turnId: string) =>
    db
      .query<{ actor: string; principal_id: string | null; ended_at: number | null }, [string]>(
        "SELECT actor, principal_id, ended_at FROM turn_journal_turns WHERE turn_id = ?",
      )
      .get(turnId);
  return { root, db, gate, journal, owner, agent, keepAs, post, changes, turn, indexed };
}

/**
 * One brain for the tests that only refuse: a refusal writes nothing, which
 * each of them asserts, so they can share it. Every test that keeps a file
 * makes its own.
 */
let sharedFixture: ReturnType<typeof setup> | undefined;
const shared = () => (sharedFixture ??= setup({ shared: true }));

const bytesAt = (root: string, path: string) => readFileSync(join(root, path));

test("an owner keeps a scratch HTML, PNG and Markdown file, and each survives the scratch prune", async () => {
  const f = await setup();
  const html = await f.keepAs({
    source: BRIEF,
    destination: "deliverables/calypso/raft-brief.html",
  });
  expect(html.status, "KEEP_HTML_STATUS").toBe(201);
  expect(html.body).toEqual({
    path: "deliverables/calypso/raft-brief.html",
    bytes: Buffer.byteLength(BRIEF_HTML),
    sha256: sha(BRIEF_HTML),
    replaced: false,
    journal: "recorded",
    indexed: null,
  });
  const png = await f.keepAs({ source: PLAN, destination: "deliverables/calypso/raft-plan.png" });
  expect(png.status, "KEEP_PNG_STATUS").toBe(201);
  expect(
    bytesAt(f.root, "deliverables/calypso/raft-plan.png").equals(PLAN_PNG),
    "KEEP_PNG_BYTES",
  ).toBe(true);
  const md = await f.keepAs({ source: NOTES, destination: "deliverables/calypso/raft-notes.md" });
  expect(md.status, "KEEP_MD_STATUS").toBe(201);
  expect(md.body.indexed, "KEEP_MD_INDEXED").toBe(true);

  // The real prune: every scratch file is past seven days old and is removed; the kept copies stay.
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const path of [BRIEF, PLAN, NOTES]) utimesSync(join(f.root, path), old, old);
  const pruned = await runCliInProcess(f.root, ["scratch", "prune", "--json"], cliEnv(f.root));
  expect(pruned.code, `KEEP_PRUNE_RAN: ${pruned.stderr}`).toBe(0);
  for (const path of [BRIEF, PLAN, NOTES])
    expect(existsSync(join(f.root, path)), `KEEP_SCRATCH_PRUNED ${path}`).toBe(false);
  expect(
    bytesAt(f.root, "deliverables/calypso/raft-brief.html").toString(),
    "KEEP_HTML_SURVIVES",
  ).toBe(BRIEF_HTML);
  expect(
    bytesAt(f.root, "deliverables/calypso/raft-plan.png").equals(PLAN_PNG),
    "KEEP_PNG_SURVIVES",
  ).toBe(true);
  expect(bytesAt(f.root, "deliverables/calypso/raft-notes.md").toString(), "KEEP_MD_SURVIVES").toBe(
    NOTES_MD,
  );
});

test("the kept file is in the host change journal as the owner's write", async () => {
  const f = await setup();
  const kept = await f.keepAs({ source: PLAN, destination: "deliverables/raft-plan.png" });
  expect(kept.status).toBe(201);
  const [change, ...more] = f.changes("deliverables/raft-plan.png");
  expect(more, "KEEP_JOURNAL_ONE_CHANGE").toEqual([]);
  expect(change, "KEEP_JOURNAL_CHANGE").toBeDefined();
  expect(change!.before_json, "KEEP_JOURNAL_CREATED").toBeNull();
  expect(JSON.parse(change!.after_json!), "KEEP_JOURNAL_AFTER").toMatchObject({
    kind: "file",
    bytes: PLAN_PNG.length,
    hash: sha(PLAN_PNG),
  });
  expect(f.turn(change!.turn_id), "KEEP_JOURNAL_TURN").toMatchObject({
    actor: "user",
    principal_id: f.owner.id,
    ended_at: expect.any(Number),
  });
});

test("a kept Markdown file is in the index after the write", async () => {
  const f = await setup();
  const kept = await f.keepAs({ source: NOTES, destination: "deliverables/raft-notes.md" });
  expect(kept.body.indexed).toBe(true);
  const listed = await runCliInProcess(f.root, ["list", "--json"], cliEnv(f.root));
  expect(listed.code, "KEEP_MD_INDEX_READABLE").toBe(0);
  expect(listed.stdout, "KEEP_MD_IN_INDEX").toContain("deliverables/raft-notes.md");
});

test("a delegated agent principal is refused, and nothing is written", async () => {
  const f = await shared();
  const response = await f.keepAs(
    { source: BRIEF, destination: "deliverables/raft-brief.html" },
    f.agent.id,
  );
  expect(response.status, "KEEP_AGENT_REFUSED").toBe(403);
  expect(existsSync(join(f.root, "deliverables")), "KEEP_AGENT_WROTE_NOTHING").toBe(false);
});

test("a request with no principal is refused", async () => {
  const f = await shared();
  const response = await f.keepAs(
    { source: BRIEF, destination: "deliverables/raft-brief.html" },
    null,
  );
  expect(response.status, "KEEP_ANONYMOUS_REFUSED").toBe(403);
  expect(existsSync(join(f.root, "deliverables"))).toBe(false);
});

test("a source outside scratch is refused", async () => {
  const f = await shared();
  const r = await f.keepAs({ source: "places/ithaca.md", destination: "deliverables/ithaca.md" });
  expect([r.status, r.body.error], "KEEP_SOURCE_NOT_SCRATCH").toEqual([400, "source_not_scratch"]);
});

test("a symlinked source is refused as not a regular file", async () => {
  const f = await shared();
  symlinkSync(join(f.root, "places/ithaca.md"), join(f.root, ".brain/scratch/2026-07-12/link.md"));
  const r = await f.keepAs({
    source: ".brain/scratch/2026-07-12/link.md",
    destination: "deliverables/link.md",
  });
  expect([r.status, r.body.error], "KEEP_SOURCE_SYMLINK").toEqual([422, "source_not_file"]);
  expect(existsSync(join(f.root, "deliverables"))).toBe(false);
});

test("a source under a symlinked scratch folder is refused", async () => {
  const f = await shared();
  mkdirSync(join(f.root, "elsewhere"));
  put(f.root, "elsewhere/sirens.html", "<p>wax</p>");
  symlinkSync(join(f.root, "elsewhere"), join(f.root, ".brain/scratch/linked"));
  const r = await f.keepAs({
    source: ".brain/scratch/linked/sirens.html",
    destination: "deliverables/sirens.html",
  });
  expect([r.status, r.body.error], "KEEP_SOURCE_SYMLINKED_FOLDER").toEqual([
    422,
    "source_not_file",
  ]);
});

test("a directory source is refused as not a regular file", async () => {
  const f = await shared();
  const r = await f.keepAs({
    source: ".brain/scratch/2026-07-12",
    destination: "deliverables/folder",
  });
  expect([r.status, r.body.error], "KEEP_SOURCE_DIRECTORY").toEqual([422, "source_not_file"]);
});

test("a FIFO source is refused as not a regular file", async () => {
  const f = await shared();
  const fifo = join(f.root, ".brain/scratch/2026-07-12/pipe");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const r = await f.keepAs({
    source: ".brain/scratch/2026-07-12/pipe",
    destination: "deliverables/pipe",
  });
  expect([r.status, r.body.error], "KEEP_SOURCE_DEVICE").toEqual([422, "source_not_file"]);
});

test("a source over the size cap is refused", async () => {
  const f = await shared();
  const big = ".brain/scratch/2026-07-12/ogygia-map.pdf";
  put(f.root, big, "");
  truncateSync(join(f.root, big), SCRATCH_KEEP_MAX_BYTES + 1);
  const r = await f.keepAs({ source: big, destination: "deliverables/ogygia-map.pdf" });
  expect([r.status, r.body.error, r.body.limit], "KEEP_SOURCE_OVER_CAP").toEqual([
    413,
    "source_too_large",
    SCRATCH_KEEP_MAX_BYTES,
  ]);
  expect(existsSync(join(f.root, "deliverables"))).toBe(false);
});

test("a source exactly at the size cap is kept", async () => {
  const f = await setup();
  const big = ".brain/scratch/2026-07-12/ogygia-map.pdf";
  put(f.root, big, "");
  truncateSync(join(f.root, big), SCRATCH_KEEP_MAX_BYTES);
  const r = await f.keepAs({ source: big, destination: "deliverables/ogygia-map.pdf" });
  expect(r.status, "KEEP_SOURCE_AT_CAP").toBe(201);
});

test("a missing (expired) source is refused", async () => {
  const f = await shared();
  const r = await f.keepAs({
    source: ".brain/scratch/2026-07-12/gone.html",
    destination: "deliverables/gone.html",
  });
  expect([r.status, r.body.error], "KEEP_SOURCE_MISSING").toEqual([404, "source_missing"]);
});

test.each([
  ["../outside.html", "destination_outside_brain"],
  ["/etc/raft.html", "destination_outside_brain"],
  ["deliverables/../../outside.html", "destination_outside_brain"],
  ["deliverables//raft.html", "destination_invalid"],
  ["deliverables/./raft.html", "destination_invalid"],
  ["deliverables/", "destination_invalid"],
  [".brain/raft.html", "destination_brain_internal"],
  [".brain/scratch/raft.html", "destination_brain_internal"],
  [".brain-index/raft.html", "destination_brain_internal"],
  [".brain-cache/raft.html", "destination_brain_internal"],
  [".brain-ui/inbox/raft.html", "destination_brain_internal"],
  [".brain-ui/model-pricing.json", "destination_brain_internal"],
  ["workspaces/argo/raft.html", "destination_brain_internal"],
  ["context/hygiene/kept.md", "destination_brain_internal"],
])("destination %s is refused as %s", async (destination, error) => {
  const f = await shared();
  const r = await f.keepAs({ source: BRIEF, destination });
  expect([r.status, r.body.error], `KEEP_DESTINATION ${destination}`).toEqual([422, error]);
});

test("a destination under a symlinked ancestor is refused, and the link target is untouched", async () => {
  const f = await shared();
  const outside = mkdtempSync(join(tmpdir(), "brain-keep-outside-"));
  clean.push(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, join(f.root, "harbour"));
  const r = await f.keepAs({ source: BRIEF, destination: "harbour/raft-brief.html" });
  expect([r.status, r.body.error], "KEEP_DESTINATION_SYMLINK_ANCESTOR").toEqual([
    422,
    "destination_symlink",
  ]);
  expect(existsSync(join(outside, "raft-brief.html")), "KEEP_SYMLINK_TARGET_UNTOUCHED").toBe(false);
});

test("a destination that is itself a symlink is refused, even with replace", async () => {
  const f = await shared();
  symlinkSync(join(f.root, "places/ithaca.md"), join(f.root, "ithaca-link.md"));
  const r = await f.keepAs({ source: NOTES, destination: "ithaca-link.md", replace: true });
  expect([r.status, r.body.error], "KEEP_DESTINATION_SYMLINK").toEqual([
    422,
    "destination_symlink",
  ]);
  expect(readFileSync(join(f.root, "places/ithaca.md"), "utf8")).toBe("# Ithaca\n");
});

test("a destination below a file is refused", async () => {
  const f = await shared();
  const r = await f.keepAs({ source: BRIEF, destination: "places/ithaca.md/raft.html" });
  expect([r.status, r.body.error], "KEEP_DESTINATION_PARENT_FILE").toEqual([
    422,
    "destination_parent_not_folder",
  ]);
});

// Every built-in tier entry, as the path itself and as a file under it, plus the rest of `.git/` and the `.env*` names.
const protectedCases = [
  ...[...PROTECTED_TIER_A, ...PROTECTED_TIER_B].flatMap((entry) => [entry, `${entry}/raft.md`]),
  ".git/objects/raft.md",
  ".git/HEAD",
  // A nested repository's internals too (the journal records nothing under any `.git`).
  "workspaces/argo/.git/config",
  "deliverables/.git/config",
  "deliverables/.git/HEAD",
  "deliverables/.GIT/hooks/post-checkout",
  ".env",
  ".env.local",
  ".ENV.production",
  "Context/Policies/raft.md",
];
test.each(protectedCases)(
  "protected destination %s is refused, even with replace",
  async (destination) => {
    const f = await shared();
    const at = join(f.root, destination);
    const state = () =>
      !existsSync(at) ? null : statSync(at).isFile() ? readFileSync(at).toString("hex") : "folder";
    const prior = state();
    const r = await f.keepAs({ source: NOTES, destination, replace: true });
    expect([r.status, r.body.error], `KEEP_PROTECTED ${destination}`).toEqual([
      422,
      "destination_protected",
    ]);
    expect(state(), `KEEP_PROTECTED_UNWRITTEN ${destination}`).toBe(prior);
  },
);

test("a policy protect entry is refused", async () => {
  const f = await setup({ protect: ["ledgers/treasury"] });
  const r = await f.keepAs({ source: NOTES, destination: "ledgers/treasury/raft.md" });
  expect([r.status, r.body.error], "KEEP_POLICY_PROTECT").toEqual([422, "destination_protected"]);
  const beside = await f.keepAs({ source: NOTES, destination: "ledgers/raft.md" });
  expect(beside.status, "KEEP_POLICY_PROTECT_SIBLING_ALLOWED").toBe(201);
});

test("the brain's own governance policy protect entries are refused, read as the server reads them", async () => {
  const f = await setup({ realPolicy: true });
  put(
    f.root,
    "context/policies/governance.md",
    "---\nschema_version: 1\nprotect:\n  - ledgers/treasury\n---\nOdysseus keeps the treasury ledger out of reach.\n",
  );
  const r = await f.keepAs({ source: NOTES, destination: "ledgers/treasury/raft.md" });
  expect([r.status, r.body.error], "KEEP_REAL_POLICY_PROTECT").toEqual([
    422,
    "destination_protected",
  ]);
  expect(existsSync(join(f.root, "ledgers")), "KEEP_REAL_POLICY_PROTECT_UNWRITTEN").toBe(false);
});

test("an existing destination is not overwritten without confirmation", async () => {
  const f = await setup();
  put(f.root, "deliverables/raft-brief.html", "<p>the first raft</p>");
  const r = await f.keepAs({ source: BRIEF, destination: "deliverables/raft-brief.html" });
  expect([r.status, r.body.error], "KEEP_EXISTING_REFUSED").toEqual([409, "destination_exists"]);
  expect(
    readFileSync(join(f.root, "deliverables/raft-brief.html"), "utf8"),
    "KEEP_EXISTING_UNCHANGED",
  ).toBe("<p>the first raft</p>");
});

test("a confirmed replace keeps the new bytes and retains the old version in the journal", async () => {
  const f = await setup();
  put(f.root, "deliverables/raft-brief.html", "<p>the first raft</p>");
  const r = await f.keepAs({
    source: BRIEF,
    destination: "deliverables/raft-brief.html",
    replace: true,
  });
  expect(r.status, "KEEP_REPLACE_STATUS").toBe(201);
  expect(r.body.replaced, "KEEP_REPLACE_FLAG").toBe(true);
  expect(readFileSync(join(f.root, "deliverables/raft-brief.html"), "utf8")).toBe(BRIEF_HTML);
  const [change] = f.changes("deliverables/raft-brief.html");
  expect(JSON.parse(change!.before_json!).hash, "KEEP_REPLACE_PRE_IMAGE").toBe(
    sha("<p>the first raft</p>"),
  );
  expect(JSON.parse(change!.after_json!).hash, "KEEP_REPLACE_POST_IMAGE").toBe(sha(BRIEF_HTML));
});

test("a confirmed replace of a gitignored file retains its pre-image first", async () => {
  const f = await setup();
  // Gitignored is still a retained version in the change journal, so the replace goes ahead.
  put(f.root, "deliverables/raft.draft.html", "<p>the first raft</p>");
  const r = await f.keepAs({
    source: BRIEF,
    destination: "deliverables/raft.draft.html",
    replace: true,
  });
  expect(r.status, "KEEP_REPLACE_IGNORED_STATUS").toBe(201);
  const [change] = f.changes("deliverables/raft.draft.html");
  expect(JSON.parse(change!.before_json!).hash, "KEEP_REPLACE_IGNORED_PRE_IMAGE").toBe(
    sha("<p>the first raft</p>"),
  );
});

test("a confirmed replace of a file over the journal's copy bound is refused, not lost", async () => {
  const f = await shared();
  const big = "deliverables/ogygia-survey.pdf";
  put(f.root, big, "");
  truncateSync(join(f.root, big), 64 * 1024 * 1024 + 1);
  const r = await f.keepAs({ source: BRIEF, destination: big, replace: true });
  expect([r.status, r.body.error], "KEEP_REPLACE_OVER_BOUND_NOT_RETAINABLE").toEqual([
    422,
    "destination_not_retainable",
  ]);
  expect(statSync(join(f.root, big)).size).toBe(64 * 1024 * 1024 + 1);
  rmSync(join(f.root, "deliverables"), { recursive: true });
});

test("an existing destination is refused without reading it", async () => {
  const f = await shared();
  const at = join(f.root, "sealed/raft-brief.html");
  put(f.root, "sealed/raft-brief.html", "<p>sealed</p>");
  chmodSync(at, 0o000);
  try {
    const r = await f.keepAs({ source: BRIEF, destination: "sealed/raft-brief.html" });
    expect([r.status, r.body.error], "KEEP_EXISTING_UNREAD").toEqual([409, "destination_exists"]);
  } finally {
    chmodSync(at, 0o644);
    rmSync(join(f.root, "sealed"), { recursive: true });
  }
});

test("a Markdown keep answers within its bound while a slow index carries on", async () => {
  let finish!: () => void;
  const slow = new Promise<void>((resolve) => (finish = resolve));
  const f = await setup({ index: () => slow, indexWaitMs: 50 });
  const r = await f.keepAs({ source: NOTES, destination: "deliverables/raft-notes.md" });
  expect([r.status, r.body.indexed], "KEEP_INDEX_BOUNDED").toEqual([201, false]);
  expect(readFileSync(join(f.root, "deliverables/raft-notes.md"), "utf8")).toBe(NOTES_MD);
  finish();
});

test("a journal that fails after the copy is in place answers kept, with an incomplete record", async () => {
  const f = await setup();
  f.journal.observe = async () => {
    throw new Error("the journal's storage went away");
  };
  const r = await f.keepAs({ source: BRIEF, destination: "deliverables/raft-brief.html" });
  expect([r.status, r.body.journal], "KEEP_JOURNAL_FAILURE_AFTER_WRITE").toEqual([
    201,
    "incomplete",
  ]);
  expect(readFileSync(join(f.root, "deliverables/raft-brief.html"), "utf8")).toBe(BRIEF_HTML);
});

test("a file name of 255 bytes is kept: the private copy's name does not grow with it", async () => {
  const f = await setup();
  const name = `${"r".repeat(250)}.html`;
  const r = await f.keepAs({ source: BRIEF, destination: `deliverables/${name}` });
  expect(r.status, "KEEP_LONG_NAME").toBe(201);
  expect(readFileSync(join(f.root, "deliverables", name), "utf8")).toBe(BRIEF_HTML);
});

test("replace does not turn a folder into a file", async () => {
  const f = await shared();
  const r = await f.keepAs({ source: BRIEF, destination: "places", replace: true });
  expect([r.status, r.body.error], "KEEP_DESTINATION_FOLDER").toEqual([
    422,
    "destination_not_file",
  ]);
});

test("a keep that cannot get the writer gate in time is refused as busy, and writes nothing", async () => {
  const f = await setup({ gateWaitMs: 50 });
  const hold = await f.gate.acquire("exclusive", "test:holder");
  try {
    const r = await f.keepAs({ source: BRIEF, destination: "deliverables/raft-brief.html" });
    expect([r.status, r.body.error], "KEEP_BUSY").toEqual([503, "busy"]);
  } finally {
    await hold.release();
  }
  expect(existsSync(join(f.root, "deliverables")), "KEEP_BUSY_WROTE_NOTHING").toBe(false);
});

test("an unknown field or a missing destination is an invalid request", async () => {
  const f = await shared();
  const extra = await f.post({ source: BRIEF, destination: "a.html", overwrite: true });
  expect(extra.status, "KEEP_UNKNOWN_FIELD").toBe(400);
  const missing = await f.post({ source: BRIEF });
  expect(missing.status, "KEEP_MISSING_FIELD").toBe(400);
});

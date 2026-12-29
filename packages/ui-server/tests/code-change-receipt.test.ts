import { NativeBrainManagerError } from "@schlessera/brain-host-runtime/internal";
import {
  createTestUiDb as createUiDb,
  openTestSqliteWriter as openSqliteWriter,
} from "./helpers/seed-ui-db.js";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { expectRejection } from "./helpers/expect-rejection.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { expect, test } from "bun:test";
import { git } from "../../core/tests/git-fixture";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { operationalStateMasks, privateStateLayout } from "../src/brain/operational-state.js";
import { CheckoutCaptureRefused } from "../src/brain/code-change-worker.js";
import {
  CODE_CHANGE_PROGRAM,
  CODE_CHECKOUT_LIST_PROGRAM,
} from "../src/brain/code-change-program.js";
import { processAlive, SELF } from "../src/brain/writer-gate.js";

const env = {
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
function fixture(format = "sha1") {
  const root = mkdtempSync("/var/tmp/odysseus-code-receipt-"),
    checkout = join(root, "checkout");
  mkdirSync(checkout);
  git(checkout, "init", "--object-format=" + format, "-q", "-b", "main");
  writeFileSync(join(checkout, "chart.md"), "Ithaca\n");
  writeFileSync(join(checkout, "lost.md"), "Troy\n");
  writeFileSync(join(checkout, ".gitignore"), "build/\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "Set sail");
  return { root, checkout, close: () => rmSync(root, { recursive: true, force: true }) };
}
function capture(checkout: string, previous?: unknown) {
  const result = Bun.spawnSync(
    ["python3", "-I", "-S", "-c", CODE_CHANGE_PROGRAM, checkout, String(16 * 1024 * 1024)],
    { env, stdin: Buffer.from(JSON.stringify(previous ?? {})) },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString());
}
test("receipt captures tracked edits, deletion and untracked files, excluding ignored output", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    unlinkSync(join(f.checkout, "lost.md"));
    writeFileSync(join(f.checkout, "new.md"), "The raft\n");
    mkdirSync(join(f.checkout, "build"));
    writeFileSync(join(f.checkout, "build", "out.js"), "generated\n");
    const receipt = capture(f.checkout);
    expect(receipt.paths, "CODE_RECEIPT_EXACT_DIFF").toEqual([
      { path: "chart.md", kind: "modified", untracked: false },
      { path: "lost.md", kind: "deleted", untracked: false },
      { path: "new.md", kind: "added", untracked: true },
    ]);
    expect(receipt.ignore_changed).toBe(false);
    expect(receipt.tree_after).toMatch(/^[0-9a-f]{40}$/);
    expect(receipt.pack.length).toBeGreaterThan(0);
  } finally {
    f.close();
  }
});

test("gitignore changes remain visible when they hide a new file", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.checkout, ".gitignore"), "build/\nhidden.md\n");
    writeFileSync(join(f.checkout, "hidden.md"), "Regenerable\n");
    const receipt = capture(f.checkout);
    expect(receipt.paths, "IGNORE_RULE_CHANGE_IS_REVIEWABLE").toEqual([
      { path: ".gitignore", kind: "modified", untracked: false },
    ]);
    expect(receipt.ignore_changed).toBe(true);
  } finally {
    f.close();
  }
});

test("checkout hooks, filter programs and fsmonitor never run during capture", () => {
  const f = fixture();
  try {
    const canary = join(f.root, "executed");
    git(f.checkout, "config", "core.fsmonitor", `touch ${canary}`);
    git(f.checkout, "config", "filter.odyssey.clean", `touch ${canary}`);
    git(f.checkout, "config", "core.hooksPath", join(f.checkout, ".git/hooks"));
    writeFileSync(
      join(f.checkout, ".git/hooks/post-index-change"),
      `#!/bin/sh\ntouch '${canary}'\n`,
      { mode: 0o755 },
    );

    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    expect(capture(f.checkout).paths).toContainEqual({
      path: "chart.md",
      kind: "modified",
      untracked: false,
    });
    expect(existsSync(canary), "GIT_PROGRAM_CANARY_NEVER_EXECUTED").toBe(false);
    writeFileSync(join(f.checkout, ".git/info/attributes"), "*.md filter=odyssey\n");
    const filtered = Bun.spawnSync(
      ["python3", "-I", "-S", "-c", CODE_CHANGE_PROGRAM, f.checkout, String(16 * 1024 * 1024)],
      { env, stdin: Buffer.from("{}") },
    );
    expect(filtered.exitCode, "FILTER_CHECKOUT_REMAINS_RESTRICTED").not.toBe(0);
    expect(filtered.stderr.toString()).toContain("Filter and encoding receipts are unsupported");
    expect(existsSync(canary), "FILTER_PROGRAM_NEVER_EXECUTED").toBe(false);
  } finally {
    f.close();
  }
});

import { workerCommand } from "../../host-runtime/src/server/worker-launcher.js";
import { WORKER_AREA_ROOT } from "../../host-runtime/src/server/worker-sandbox.js";
import { restrictFailedCheckouts } from "../src/brain/checkout-restrictions.js";

import { createTurnJournal } from "../src/brain/turn-journal.js";
import {
  createNativeJournalFixture,
  fixtureDelta,
  inventory,
} from "./helpers/native-journal-fixture.js";
import { createFixtureMaintenanceHost } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { renameSync } from "node:fs";

test("durable checkout receipt replaces checkout rows while notes keep byte before-images", async () => {
  const f = fixture(),
    brain = join(f.root, "brain"),
    dbPath = join(f.root, "ui.db");
  mkdirSync(join(brain, "workspaces"), { recursive: true });
  const checkout = join(brain, "workspaces", "argo");
  renameSync(f.checkout, checkout);
  writeFileSync(join(brain, "note.md"), "Ithaca\n");
  const native = createNativeJournalFixture(brain, f.root),
    maintenance = createFixtureMaintenanceHost(brain);
  const db = createUiDb(dbPath),
    journal = createTurnJournal(db, {
      nativeManager: native.manager,
      brainPath: brain,
      dbPath,
      objectsRoot: join(f.root, "objects"),
      codeChanges: { maintenance },
    });
  try {
    await journal.begin(
      "sail",
      {
        sessionId: "ithaca",
        actor: "interactive",
        model: null,
        profile: "governed",
        policyHash: null,
        workspaceReadOnly: false,
        workspacesWritable: true,
      },
      () => {},
    );
    expect(
      journal.details("ithaca", "sail")?.codeChanges?.[0]?.state,
      "COVERAGE_STARTS_AFTER_DURABLE_RECEIPT",
    ).toBe("recording");
    writeFileSync(join(checkout, "chart.md"), "Scheria\n");
    writeFileSync(join(brain, "note.md"), "Return to Ithaca\n");
    await journal.observe();
    await journal.finish("sail");
    const details = journal.details("ithaca", "sail")!;
    expect(
      details.changes.map((item) => item.path),
      "CHECKOUT_HAS_NO_FILE_ROWS",
    ).toEqual(["note.md"]);
    expect(details.changes[0]!.before?.hash, "NOTE_BEFORE_IMAGE_RETAINED").toBeString();
    expect(details.codeChanges, "ONE_COMPLETE_RECEIPT_PER_CHECKOUT").toHaveLength(1);
    expect(details.codeChanges![0]).toMatchObject({
      state: "complete",
      paths: [{ path: "chart.md", kind: "modified", untracked: false }],
    });
    expect(
      db
        .query(
          "SELECT count(*) AS n FROM turn_journal_object_refs r JOIN turn_journal_code_receipts c ON r.hash=c.pack_hash AND r.turn_id=c.turn_id",
        )
        .get(),
    ).toEqual({ n: 1 });
  } finally {
    await journal.close();
    maintenance.cleanup();
    await native.close();
    db.close();
    f.close();
  }
});

import { readFileSync, existsSync } from "node:fs";
import { CODE_CHANGE_PREVIEW_PROGRAM } from "../src/brain/code-change-program.js";
test("owned endpoint pack previews after checkout removal, and revert requires the exact fresh tree", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    writeFileSync(join(f.checkout, "new.md"), "The raft\n");
    unlinkSync(join(f.checkout, "lost.md"));
    const receipt = capture(f.checkout);
    writeFileSync(join(f.checkout, "chart.md"), "Later owner edit\n");
    const conflict = capture(f.checkout, {
      ...receipt,
      operation: "revert",
      expected_tree: receipt.tree_after,
    });
    expect(conflict.status, "REVERT_REFUSES_LATER_TREE").toBe("conflict");
    expect(conflict.current.tree_after).not.toBe(receipt.tree_after);
    expect(conflict.currentPreview, "CONFLICT_SHOWS_ACTUAL_CURRENT_BYTES").toMatchObject({
      inline: true,
      diff: expect.stringContaining("Later owner edit"),
    });
    expect(readFileSync(join(f.checkout, "chart.md"), "utf8")).toBe("Later owner edit\n");
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    expect(
      capture(f.checkout, { ...receipt, operation: "revert", expected_tree: receipt.tree_after })
        .status,
      "REVERT_RESTORES_EXACT_ENDPOINT",
    ).toBe("restored");
    expect(readFileSync(join(f.checkout, "chart.md"), "utf8")).toBe("Ithaca\n");
    expect(readFileSync(join(f.checkout, "lost.md"), "utf8")).toBe("Troy\n");
    expect(existsSync(join(f.checkout, "new.md"))).toBe(false);
    rmSync(f.checkout, { recursive: true });
    const preview = Bun.spawnSync(["python3", "-I", "-S", "-c", CODE_CHANGE_PREVIEW_PROGRAM], {
      env,
      stdin: Buffer.from(JSON.stringify(receipt)),
    });
    expect(preview.exitCode, preview.stderr.toString()).toBe(0);
    expect(
      JSON.parse(preview.stdout.toString()),
      "OWNED_ENDPOINTS_SURVIVE_SOURCE_DELETION",
    ).toMatchObject({ inline: true, diff: expect.stringContaining("+Scheria") });
  } finally {
    f.close();
  }
});

test("index-added files are tracked while new files remain untracked", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.checkout, "staged.md"), "Athena\n");
    git(f.checkout, "add", "staged.md");
    writeFileSync(join(f.checkout, "new.md"), "Penelope\n");
    expect(capture(f.checkout).paths, "INDEX_TRACKING_IS_PRESERVED").toEqual([
      { path: "new.md", kind: "added", untracked: true },
      { path: "staged.md", kind: "added", untracked: false },
    ]);
  } finally {
    f.close();
  }
});

test("a force-added file under an ignored path is in the receipt, as tracked (#4363)", () => {
  const f = fixture();
  try {
    mkdirSync(join(f.checkout, "build"));
    writeFileSync(join(f.checkout, "build", "keep.js"), "kept\n");
    git(f.checkout, "add", "-f", "build/keep.js");
    writeFileSync(join(f.checkout, "build", "out.js"), "generated\n");
    expect(capture(f.checkout).paths, "INDEXED_IGNORED_FILE_IS_TRACKED").toEqual([
      { path: "build/keep.js", kind: "added", untracked: false },
    ]);
  } finally {
    f.close();
  }
});

for (const shape of ["committed file", "uncommitted file", "parent"] as const)
  test(`restore never replaces an ignored ${shape} it did not record (#4363)`, () => {
    const f = fixture();
    try {
      mkdirSync(join(f.checkout, "route"));
      writeFileSync(join(f.checkout, "route", "raft.md"), "Ogygia\n");
      git(f.checkout, "add", ".");
      git(f.checkout, "commit", "-qm", "Build the raft");
      // The turn before left a file no commit holds; this one deletes it.
      writeFileSync(join(f.checkout, "new.md"), "Ogygia\n");
      const before = capture(f.checkout);
      unlinkSync(join(f.checkout, "new.md"));
      writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
      unlinkSync(join(f.checkout, "lost.md"));
      rmSync(join(f.checkout, "route"), { recursive: true });
      const receipt = capture(f.checkout, { tree_before: before.tree_after, pack: before.pack });
      // Something the ignore rules hide now stands where a file would return.
      const at = { "committed file": "lost.md", "uncommitted file": "new.md", parent: "route" }[
        shape
      ];
      writeFileSync(join(f.checkout, ".git/info/exclude"), at + "\n");
      writeFileSync(join(f.checkout, at), "Penelope's own\n");
      const result = capture(f.checkout, {
        ...receipt,
        operation: "revert",
        expected_tree: receipt.tree_after,
      });
      expect(result.status, "HIDDEN_CONTENT_IS_A_CONFLICT").toBe("conflict");
      expect(result.expected).toBe(receipt.tree_after);
      expect(result.current.paths, "CONFLICT_NAMES_THE_HIDDEN_PATH").toContainEqual({
        path: at,
        kind: shape === "parent" ? "added" : "modified",
        untracked: shape === "parent",
      });
      expect(result.currentPreview.diff, "CONFLICT_SHOWS_THE_HIDDEN_CONTENT").toContain(
        "+Penelope's own",
      );
      expect(readFileSync(join(f.checkout, at), "utf8"), "HIDDEN_CONTENT_SURVIVES").toBe(
        "Penelope's own\n",
      );
      expect(readFileSync(join(f.checkout, "chart.md"), "utf8"), "CONFLICT_RESTORES_NOTHING").toBe(
        "Scheria\n",
      );
    } finally {
      f.close();
    }
  });

test("a recorded file that ignore rules hide later can still be restored (#4363)", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.checkout, "new.md"), "The raft\n");
    const receipt = capture(f.checkout);
    writeFileSync(join(f.checkout, ".git/info/exclude"), "new.md\n");
    expect(
      capture(f.checkout, { ...receipt, operation: "revert", expected_tree: receipt.tree_after })
        .status,
      "UNCHANGED_RECORDED_FILE_IS_NO_CONFLICT",
    ).toBe("restored");
    expect(existsSync(join(f.checkout, "new.md"))).toBe(false);
  } finally {
    f.close();
  }
});

test("a restore reports what its receipt could not see, and removes none of it (#4390)", () => {
  const f = fixture();
  const restore = (receipt: { tree_after: string }) =>
    capture(f.checkout, { ...receipt, operation: "revert", expected_tree: receipt.tree_after });
  try {
    // The turn hid its own new file, a changed one and a clone behind its ignore rule.
    writeFileSync(join(f.checkout, "raft.md"), "The raft\n");
    mkdirSync(join(f.checkout, "clone"));
    git(join(f.checkout, "clone"), "init", "-q");
    writeFileSync(join(f.checkout, "clone", "oar.md"), "An oar\n");
    writeFileSync(join(f.checkout, ".gitignore"), "build/\nraft.md\nclone/\n");
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    const receipt = capture(f.checkout);
    expect(receipt.paths.map((item: { path: string }) => item.path)).toEqual([
      ".gitignore",
      "chart.md",
    ]);
    const result = restore(receipt);
    expect(result.status).toBe("restored");
    expect(result.residual, "A_RESTORE_NAMES_WHAT_IT_LEFT").toEqual({
      paths: [
        { path: "clone/", kind: "added" },
        { path: "raft.md", kind: "added" },
      ],
    });
    expect(readFileSync(join(f.checkout, "raft.md"), "utf8")).toBe("The raft\n");
    expect(readFileSync(join(f.checkout, "chart.md"), "utf8")).toBe("Ithaca\n");
    // Without the leftovers the same restore has nothing to report.
    rmSync(join(f.checkout, "clone"), { recursive: true });
    unlinkSync(join(f.checkout, "raft.md"));
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    symlinkSync("chart.md", join(f.checkout, "link.md"));
    chmodSync(join(f.checkout, "lost.md"), 0o755);
    expect(restore(capture(f.checkout)), "A_COMPLETE_RESTORE_HAS_NO_RESIDUAL").not.toHaveProperty(
      "residual",
    );
  } finally {
    f.close();
  }
});

test("a restore keeps an ignored file of the earlier tree out of its residual (#4390)", () => {
  const f = fixture();
  try {
    // An earlier turn's endpoint has a file and a link no commit holds; both are ignored since.
    writeFileSync(join(f.checkout, "new.md"), "Ogygia\n");
    symlinkSync("new.md", join(f.checkout, "link.md"));
    chmodSync(join(f.checkout, "new.md"), 0o755);
    const before = capture(f.checkout);
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    const receipt = capture(f.checkout, { tree_before: before.tree_after, pack: before.pack });
    writeFileSync(join(f.checkout, ".git/info/exclude"), "new.md\nlink.md\n");
    const result = capture(f.checkout, {
      ...receipt,
      operation: "revert",
      expected_tree: receipt.tree_after,
    });
    expect(result.status).toBe("restored");
    expect(result, "AN_IGNORED_FILE_THAT_IS_AS_BEFORE_IS_NO_RESIDUAL").not.toHaveProperty(
      "residual",
    );
  } finally {
    f.close();
  }
});

for (const [names, fleet, prefix, most] of [
  ["many short", 1_200, "ship-", 1_000],
  // Six bytes of JSON for each letter: far fewer fit.
  ["many long", 3_000, "é".repeat(120), 400],
] as const)
  test(`a conflict over ${names} paths stays a conflict, with a cut list (#4390)`, () => {
    const f = fixture();
    try {
      writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
      const receipt = capture(f.checkout);
      for (let ship = 0; ship < fleet; ship++)
        writeFileSync(join(f.checkout, `${prefix}${ship}`), "");
      const conflict = capture(f.checkout, {
        ...receipt,
        operation: "revert",
        expected_tree: receipt.tree_after,
      });
      expect(conflict.status).toBe("conflict");
      expect(
        JSON.stringify(conflict).replace(/[\u0080-\uffff]/g, "\\u0000").length,
        "THE_ANSWER_FITS_THE_HOST_LIMIT",
      ).toBeLessThan(2 * 1024 * 1024);
      expect(conflict.current).toMatchObject({ paths_total: fleet + 1, paths_truncated: true });
      expect(conflict.current.paths.length).toBeGreaterThan(most / 2);
      expect(conflict.current.paths.length, "THE_LIST_IS_BOUNDED").toBeLessThanOrEqual(most);
      expect(readFileSync(join(f.checkout, "chart.md"), "utf8")).toBe("Scheria\n");
    } finally {
      f.close();
    }
  });

test("a file ignored only through core.excludesFile is an untracked addition a restore can return (#4363)", () => {
  const f = fixture();
  try {
    const rules = join(f.root, "excludes");
    writeFileSync(rules, "scratch.md\n");
    git(f.checkout, "config", "core.excludesFile", rules);
    writeFileSync(join(f.checkout, "scratch.md"), "Knots\n");
    const receipt = capture(f.checkout);
    expect(receipt.paths, "CONFIGURED_EXCLUDES_ARE_NOT_READ").toEqual([
      { path: "scratch.md", kind: "added", untracked: true },
    ]);
    const preview = Bun.spawnSync(["python3", "-I", "-S", "-c", CODE_CHANGE_PREVIEW_PROGRAM], {
      env,
      stdin: Buffer.from(JSON.stringify(receipt)),
    });
    expect(
      JSON.parse(preview.stdout.toString()).diff,
      "WHAT_A_RESTORE_REMOVES_STAYS_IN_THE_RECEIPT",
    ).toContain("+Knots");
  } finally {
    f.close();
  }
});

for (const [format, companion] of [
  ["sha1", "present"],
  ["sha256", "present"],
  ["sha1", "missing"],
] as const)
  test(`a split index in a ${format} checkout with its shared file ${companion} (#4363)`, () => {
    const f = fixture(format);
    try {
      git(f.checkout, "update-index", "--split-index");
      writeFileSync(join(f.checkout, "staged.md"), "Athena\n");
      git(f.checkout, "add", "staged.md");
      writeFileSync(join(f.checkout, "new.md"), "Penelope\n");
      const shared = readdirSync(join(f.checkout, ".git")).filter((name) =>
        name.startsWith("sharedindex."),
      );
      expect(shared).not.toEqual([]);
      if (companion === "present") {
        expect(capture(f.checkout).paths, "SPLIT_INDEX_RECEIPT_IS_EXACT").toEqual([
          { path: "new.md", kind: "added", untracked: true },
          { path: "staged.md", kind: "added", untracked: false },
        ]);
        return;
      }
      for (const name of shared) unlinkSync(join(f.checkout, ".git", name));
      const refused = Bun.spawnSync(
        ["python3", "-I", "-S", "-c", CODE_CHANGE_PROGRAM, f.checkout, String(16 * 1024 * 1024)],
        { env, stdin: Buffer.from("{}") },
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr.toString(), "BROKEN_SPLIT_INDEX_IS_REFUSED_BY_NAME").toContain(
        "sharedindex",
      );
    } finally {
      f.close();
    }
  });

import {
  launchFixtureAgentWorker,
  prepareFixtureWorkerSandbox,
  createFixtureWorkerStartupView,
} from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
test("a writable governed worker cannot read or write receipt storage or its endpoint packs", async () => {
  // The database is a link to another volume, so the packs' masks do not cover it.
  const f = inBrainCodeJournal(undefined, { hostLayout: true });
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("sail");
    const { pack_hash } = f.db
      .query("SELECT pack_hash FROM turn_journal_code_receipts WHERE turn_id='sail'")
      .get() as { pack_hash: string };
    const { journalRoot, privateStatePaths } = privateStateLayout({
      dbPath: f.dbPath,
      compute: { keys: {}, stateDir: null },
    });
    expect(journalRoot, "THE_FIXTURE_USES_THE_HOSTS_LAYOUT").toBe(f.objectsRoot);
    const pack = [...new Bun.Glob("**/*").scanSync({ cwd: realpathSync(f.objectsRoot) })].find(
      (path) => path.includes(pack_hash.slice(-32)),
    )!;
    const note = join(f.brain, "note.md"),
      targets = {
        interface: realpathSync(f.dbPath),
        receipts: journalDatabasePath(f.dbPath),
        endpoints: join(realpathSync(f.objectsRoot), pack),
      };
    const kept = Object.values(targets).map((path) => readFileSync(path));
    const reach = async (maskPaths: string[]) => {
      const program = `import {closeSync,openSync,writeFileSync} from "node:fs";const attempt=(path,flags)=>{try{closeSync(openSync(path,flags));return true}catch{return false}};writeFileSync(${JSON.stringify(note)},"Ithaca");console.log(JSON.stringify(Object.fromEntries(Object.entries(${JSON.stringify(targets)}).map(([name,path])=>[name,[attempt(path,"r"),attempt(path,"r+")]]))));`;
      const worker = launchFixtureAgentWorker({
        brainPath: f.brain,
        sandbox: {
          ...prepareFixtureWorkerSandbox(f.brain, { profile: "governed", areas: [], maskPaths }),
          // A place the host shows its workers: only the state's own masks hide what is in it.
          readPaths: [process.execPath, join(f.root, "volume")],
        },
        env: {},
        command: [process.execPath, "--no-env-file", "-e", program],
      });
      worker.stdin.end();
      const [code, stdout, stderr] = await Promise.all([
        worker.exited,
        new Response(worker.stdout as any).text(),
        new Response(worker.stderr as any).text(),
      ]);
      expect(code, stderr).toBe(0);
      return JSON.parse(stdout);
    };
    const masks = operationalStateMasks({
      brainPath: f.brain,
      dbPath: f.dbPath,
      privateStatePaths,
    });
    expect(await reach(masks), "WORKER_CANNOT_REACH_RECEIPT_OR_ENDPOINTS").toEqual({
      interface: [false, false],
      receipts: [false, false],
      endpoints: [false, false],
    });
    expect(readFileSync(note, "utf8"), "THE_WORKER_CAN_WRITE_THE_BRAIN").toBe("Ithaca");
    // Without its own mask each can be read, so the refusals above are the masks' doing.
    const without = (path: string) => masks.filter((mask) => !isWithin(mask, path));
    expect(await reach(without(targets.receipts)), "RECEIPTS_NEED_THE_DATABASE_MASK").toEqual({
      interface: [true, false],
      receipts: [true, false],
      endpoints: [false, false],
    });
    expect(await reach(without(targets.endpoints)), "PACKS_NEED_THE_JOURNAL_ROOT_MASK").toEqual({
      interface: [false, false],
      receipts: [false, false],
      endpoints: [true, false],
    });
    expect(Object.values(targets).map((path) => readFileSync(path))).toEqual(kept);
  } finally {
    await f.close();
  }
});

for (const phase of ["before", "after"] as const)
  test(`process crash ${phase} receipt coverage preserves the durable boundary`, async () => {
    const f = fixture(),
      brain = join(f.root, "brain"),
      dbPath = join(f.root, "ui.db");
    mkdirSync(join(brain, "workspaces"), { recursive: true });
    renameSync(f.checkout, join(brain, "workspaces", "argo"));
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "helpers/code-receipt-crash.ts"), f.root, phase],
        { env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, stderr).not.toBe(0);
      if (phase === "after")
        expect(stdout, "EXCLUSION_REQUIRES_COMMITTED_RECEIPT_AND_PINNED_PACK").toContain(
          "EXCLUSION_HAS_COMMITTED_RECEIPT_AND_PINNED_PACK",
        );
      expect(child.signalCode, "RECEIPT_CRASH_IS_SIGKILL").toBe("SIGKILL");
      expect(stdout, "RECEIPT_CRASH_REACHED_EXACT_BARRIER").toContain(`CRASH_POINT ${phase}`);
      const db = createUiDb(dbPath),
        native = createNativeJournalFixture(brain, f.root),
        maintenance = createFixtureMaintenanceHost(brain);
      const journal = createTurnJournal(db, {
        nativeManager: native.manager,
        brainPath: brain,
        dbPath,
        objectsRoot: join(f.root, "objects"),
        codeChanges: { maintenance },
      });
      try {
        await journal.ready;
        const details = journal.details("ithaca", "crash-sail")!;
        expect(details.summary.state, "INTERRUPTED_CODE_TURN_IS_NEVER_CLEAN").toBe("partial");
        expect(details.codeChanges?.length ?? 0, "COVERAGE_NEVER_PRECEDES_DURABLE_ENDPOINTS").toBe(
          phase === "after" ? 1 : 0,
        );
        if (phase === "after") {
          expect(details.codeChanges![0]!.state).toBe("partial");
          rmSync(join(brain, "workspaces", "argo"), { recursive: true });
          expect(
            await journal.codePreview("ithaca", "crash-sail", "workspaces/argo"),
            "CRASH_RECOVERY_OWNS_ENDPOINT_OBJECTS",
          ).toMatchObject({ inline: true });
        } else
          expect(
            readFileSync(join(brain, "workspaces", "argo", "chart.md"), "utf8"),
            "BEFORE_RECEIPT_ORIGINAL_IS_UNTOUCHED",
          ).toBe("Ithaca\n");
      } finally {
        await journal.close();
        maintenance.cleanup();
        await native.close();
        db.close();
      }
    } finally {
      f.close();
    }
  });

import { cpSync } from "node:fs";
import { referenceWorktreeJournalPath } from "../src/brain/reference-worktree-journal.js";
import { referencePoolDouble } from "./helpers/reference-pool-double.js";
test("managed checkout receipts capture at release and turn end without per-result Git or file rows", async () => {
  const f = fixture(),
    brain = join(f.root, "brain"),
    dbPath = join(f.root, "ui.db");
  mkdirSync(brain);
  writeFileSync(join(brain, "note.md"), "Ithaca\n");
  const native = createNativeJournalFixture(brain, f.root),
    maintenance = createFixtureMaintenanceHost(brain);
  const allowance = 32 * 1024 * 1024;
  writeFileSync(join(f.checkout, "cargo.bin"), Buffer.alloc(17 * 1024 * 1024, 97));
  git(f.checkout, "add", "cargo.bin");
  git(f.checkout, "commit", "-qm", "Stow the cargo");
  const pool = referencePoolDouble(join(f.root, "pool"), { operationBytes: allowance }),
    source = await pool.poolCreate(crypto.randomUUID(), "source", null, allowance);
  cpSync(f.checkout, source.path!, { recursive: true });
  await pool.poolSeal(source.id);
  const tree = await pool.poolCreate(crypto.randomUUID(), "worktree", source.id, allowance);
  const unsupported = async () => {
    throw Error("No private reader in this fixture");
  };
  const db = createUiDb(dbPath),
    journal = createTurnJournal(db, {
      nativeManager: native.manager,
      brainPath: brain,
      dbPath,
      objectsRoot: join(f.root, "objects"),
      codeChanges: { maintenance },
      referencePool: {
        ...pool,
        poolReadCheckpoint: unsupported,
        poolStatCheckpoint: unsupported,
        poolListCheckpoint: unsupported,
      },
    });
  try {
    const metadata = {
      sessionId: "ithaca",
      actor: "interactive" as const,
      model: null,
      profile: "governed" as const,
      policyHash: null,
      workspaceReadOnly: true,
    };
    db.query(
      "INSERT INTO reference_worktrees (id,principal_id,domain,repository,revision,source_root,allowance,state,created_at,accessed_at) VALUES (?,?,?,?,?,?,?,'active',0,0)",
    ).run(tree.id, "odysseus", "public", "file:///fixture/argo.git", "main", source.id, allowance);
    await journal.begin("sail", metadata, () => {});
    await journal.begin("other", metadata, () => {});
    await journal.attachWorktree("sail", tree.id);
    const key = `reference-worktree://${tree.id}/`;
    expect(
      journal.worktrees("sail"),
      "MANAGED_CAPTURE_USES_POOL_ALLOWANCE_ABOVE_IN_BRAIN_BOUND",
    ).toEqual([tree.id]);
    expect(journal.summary("sail").changedFiles, "UNCHANGED_CHECKOUT_IS_NOT_A_CHANGE").toBe(0);
    const checkpoints = pool.events.filter((event) => event.operation === "checkpoint").length;
    writeFileSync(join(tree.path!, "chart.md"), "Scheria\n");
    await journal.observe();
    expect(
      pool.events.filter((event) => event.operation === "checkpoint").length,
      "NO_GIT_CHECKPOINT_PER_TOOL_OBSERVATION",
    ).toBe(checkpoints);
    await journal.releaseWorktree("sail", tree.id);
    expect(journal.details("ithaca", "sail")!.codeChanges![0]).toMatchObject({
      checkout: key,
      paths: [{ path: "chart.md", kind: "modified" }],
    });
    expect(
      [
        journal.summary("sail").changedFiles,
        journal.summary("sail").changedFiles,
        journal.summary("sail").changedFiles,
      ],
      "RECEIPT_SUMMARY_READS_NEVER_MUTATE_CACHED_COUNTS",
    ).toEqual([1, 1, 1]);
    expect(
      [1, 2, 3].map(() => journal.summary("sail").keptFiles),
      "RECEIPT_SUMMARY_READS_NEVER_MUTATE_CACHED_KEPT_COUNTS",
    ).toEqual([1, 1, 1]);
    writeFileSync(join(tree.path!, "raft.md"), "The raft\n");
    await journal.finish("sail");
    expect(journal.details("ithaca", "sail")!.codeChanges![0]).toMatchObject({
      state: "complete",
      paths: [
        { path: "chart.md", kind: "modified" },
        { path: "raft.md", kind: "added" },
      ],
    });
    expect(journal.details("ithaca", "sail")!.changes, "MANAGED_CHECKOUT_HAS_NO_FILE_ROWS").toEqual(
      [],
    );
    expect(journal.summary("sail").changedFiles, "CHECKOUT_SUMMARY_COUNTS_CHANGED_PATHS").toBe(2);
    expect(
      journal.details("ithaca", "other")!.codeChanges,
      "CHECKOUT_EVIDENCE_BELONGS_ONLY_TO_HOLDING_TURN",
    ).toBeUndefined();
    expect(journal.summary("other").state, "OTHER_TURN_REMAINS_USABLE").toBe("recording");
    await journal.finish("other");
  } finally {
    await journal.close();
    maintenance.cleanup();
    await native.close();
    db.close();
    f.close();
  }
});

test("inspection-only turns invoke no checkout maintenance and write no receipt", async () => {
  const f = fixture(),
    brain = join(f.root, "brain"),
    dbPath = join(f.root, "ui.db");
  mkdirSync(brain);
  const native = createNativeJournalFixture(brain, f.root);
  const db = createUiDb(dbPath);
  let calls = 0;
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath,
    objectsRoot: join(f.root, "objects"),
    codeChanges: {
      maintenance: {},
      prepare: async () => {
        calls++;
        throw Error("Inspection must not run checkout maintenance");
      },
    },
  });
  try {
    await journal.begin(
      "inspect",
      {
        sessionId: "ithaca",
        actor: "interactive",
        model: null,
        profile: "governed",
        policyHash: null,
        workspaceReadOnly: true,
      },
      () => {},
    );
    await journal.finish("inspect");
    expect(calls, "NO_WRITABLE_CHECKOUT_RUNS_NO_GIT").toBe(0);
    expect(
      db
        .query(
          "SELECT name FROM journal.sqlite_schema WHERE type='table' AND name GLOB 'turn_journal_code_*'",
        )
        .all(),
      "INSPECTION_NEVER_ALLOCATES_RECEIPT_TABLES",
    ).toEqual([]);
  } finally {
    await journal.close();
    await native.close();
    db.close();
    f.close();
  }
});

for (const profile of ["governed", "strict"] as const)
  for (const newSession of [false, true])
    test(`an unsupported writable checkout restricts only its receipt and leaves the writer and notes usable (${profile}, new session: ${newSession})`, async () => {
      const f = fixture(),
        brain = join(f.root, "brain"),
        dbPath = join(f.root, "ui.db");
      mkdirSync(join(brain, "workspaces"), { recursive: true });
      const checkout = join(brain, "workspaces", "argo");
      renameSync(f.checkout, checkout);
      const unsupported = join(brain, "workspaces", "zeus");
      cpSync(checkout, unsupported, { recursive: true });
      writeFileSync(join(unsupported, ".gitattributes"), "*.md filter=lfs\n");
      writeFileSync(join(brain, "note.md"), "Ithaca\n");
      const native = createNativeJournalFixture(brain, f.root),
        maintenance = createFixtureMaintenanceHost(brain),
        db = createUiDb(dbPath);
      const journal = createTurnJournal(db, {
        nativeManager: native.manager,
        brainPath: brain,
        dbPath,
        objectsRoot: join(f.root, "objects"),
        codeChanges: { maintenance },
      });
      const metadata = {
        sessionId: "ithaca",
        actor: "interactive" as const,
        model: null,
        profile,
        policyHash: null,
      };
      try {
        const error = await journal
          .begin(
            "writer",
            {
              ...metadata,
              sessionId: newSession ? null : metadata.sessionId,
              workspaceReadOnly: false,
              workspacesWritable: true,
            },
            () => {},
          )
          .then(
            () => undefined,
            (error) => error,
          );
        expect(error, "ONE_CHECKOUT_FAILURE_ADMITS_WRITER").toBeUndefined();
        expect(journal.summary("writer").state).toBe("recording");
        expect(
          journal.restrictedCheckouts("writer"),
          "CHECKOUT_RESTRICTION_PRECEDES_SESSION_BINDING",
        ).toEqual(["workspaces/zeus"]);
        const sandbox = prepareFixtureWorkerSandbox(brain, {
          profile,
          codeChanges: true,
          areas: ["workspaces"],
        });
        expect(sandbox.profile).toBe(profile);
        restrictFailedCheckouts(sandbox, journal.restrictedCheckouts("writer"));
        if (newSession) await journal.bindSession("writer", metadata.sessionId);
        expect(
          db
            .query("SELECT count(*) AS n FROM turn_journal_code_receipts WHERE turn_id='writer'")
            .get(),
          "HEALTHY_CHECKOUT_RETAINS_RECEIPT",
        ).toEqual({ n: 1 });
        expect(
          journal
            .details("ithaca", "writer")!
            .missing.some((item) => item.reason.includes("code_capture_failed")),
          "REFUSAL_CAUSE_IS_DURABLE_AND_OWNER_VISIBLE",
        ).toBe(true);
        const workerRoot =
          profile === "strict" ? join(WORKER_AREA_ROOT, "workspaces") : join(brain, "workspaces");
        const failedTarget = join(workerRoot, "zeus"),
          healthyTarget = join(workerRoot, "argo/chart.md");
        const program = `import {writeFileSync,renameSync} from "node:fs";const attempt=fn=>{try{fn();return true}catch{return false}};console.log(JSON.stringify([attempt(()=>writeFileSync(${JSON.stringify(join(failedTarget, "chart.md"))},"uncovered")),attempt(()=>renameSync(${JSON.stringify(failedTarget)},${JSON.stringify(failedTarget + "-moved")})),attempt(()=>writeFileSync(${JSON.stringify(healthyTarget)},"Scheria\\n"))]));`;
        let result: unknown;
        if (profile === "strict") {
          // Exercise the real namespace/mount planner with an owned copied output.
          // Native stage acquisition and quota qualification have separate proof.
          const view = createFixtureWorkerStartupView(brain),
            stage = join(f.root, "strict-stage");
          cpSync(join(view.root, "workspaces"), join(stage, "workspaces"), { recursive: true });
          try {
            const worker = Bun.spawnSync(
              workerCommand({
                brainPath: brain,
                startupView: view,
                sandbox,
                areaOutput: { source: stage },
                env: {},
                command: [process.execPath, "--no-env-file", "-e", program],
              }),
              { env: {}, stdout: "pipe", stderr: "pipe" },
            );
            expect(worker.exitCode, worker.stderr.toString()).toBe(0);
            result = JSON.parse(worker.stdout.toString());
            cpSync(join(stage, "workspaces/argo/chart.md"), join(checkout, "chart.md"));
          } finally {
            await view.cleanup();
          }
        } else {
          const worker = launchFixtureAgentWorker({
            brainPath: brain,
            sandbox,
            env: {},
            command: [process.execPath, "--no-env-file", "-e", program],
          });
          worker.stdin.end();
          const [code, stdout, stderr] = await Promise.all([
            worker.exited,
            new Response(worker.stdout as any).text(),
            new Response(worker.stderr as any).text(),
          ]);
          expect(code, stderr).toBe(0);
          result = JSON.parse(stdout);
        }
        expect(result, "FAILED_CHECKOUT_READ_ONLY_HEALTHY_CHECKOUT_WRITABLE").toEqual([
          false,
          false,
          true,
        ]);
        await journal.finish("writer");
        expect(journal.summary("writer").state, "CHECKOUT_GAP_NEVER_READS_CLEAN").toBe("partial");
        expect(journal.details("ithaca", "writer")!.codeChanges![0]).toMatchObject({
          checkout: "workspaces/argo",
          state: "complete",
          paths: [{ path: "chart.md", kind: "modified" }],
        });
        await journal.begin("inspection", { ...metadata, workspaceReadOnly: true }, () => {});
        writeFileSync(join(brain, "note.md"), "Return to Ithaca\n");
        await journal.finish("inspection");
        expect(
          journal.summary("inspection").state,
          "ONE_CHECKOUT_FAILURE_DOES_NOT_DISABLE_OTHER_TURNS",
        ).toBe("complete");
        expect(journal.details("ithaca", "inspection")!.changes.map((item) => item.path)).toEqual([
          "note.md",
        ]);
      } finally {
        await journal.close();
        maintenance.cleanup();
        await native.close();
        db.close();
        f.close();
      }
    });

test("receipt endpoint objects use the checkout's Git object format", () => {
  const f = fixture("sha256");
  try {
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    const receipt = capture(f.checkout);
    expect(receipt.tree_after, "SHA256_ENDPOINTS_ARE_GIT_OBJECTS").toMatch(/^[0-9a-f]{64}$/);
    expect(
      capture(f.checkout, { ...receipt, operation: "revert", expected_tree: receipt.tree_after })
        .status,
    ).toBe("restored");
    expect(readFileSync(join(f.checkout, "chart.md"), "utf8")).toBe("Ithaca\n");
  } finally {
    f.close();
  }
});

import { createTurnScope } from "../src/brain/turn-scope.js";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
for (const boundary of ["release", "finish", "mixed", "lost", "storage"] as const)
  test(`checkout ${boundary} failure preserves the shared hold and other turns' workers`, async () => {
    const f = fixture(),
      brain = join(f.root, "brain"),
      dbPath = join(f.root, "ui.db");
    mkdirSync(brain);
    writeFileSync(join(brain, "note.md"), "Ithaca\n");
    const native = createNativeJournalFixture(brain, f.root),
      maintenance = createFixtureMaintenanceHost(brain),
      db = createUiDb(dbPath);
    const pool = referencePoolDouble(join(f.root, "pool")),
      source = await pool.poolCreate(crypto.randomUUID(), "source", null, 1024 * 1024);
    cpSync(f.checkout, source.path!, { recursive: true });
    await pool.poolSeal(source.id);
    const tree = await pool.poolCreate(crypto.randomUUID(), "worktree", source.id, 1024 * 1024);
    const unsupported = async () => {
      throw Error("No private reader in this fixture");
    };
    let now = Date.now();
    const open = () =>
      createTurnJournal(db, {
        now: () => now,
        nativeManager: native.manager,
        brainPath: brain,
        dbPath,
        objectsRoot: join(f.root, "objects"),
        codeChanges: { maintenance },
        referencePool: {
          ...pool,
          poolCheckpoint: (...args) => pool.poolCheckpoint(...args),
          poolReadCheckpoint: unsupported,
          poolStatCheckpoint: unsupported,
          poolListCheckpoint: unsupported,
        },
      });
    let journal = open();
    const metadata = {
      sessionId: "ithaca",
      actor: "interactive" as const,
      model: null,
      profile: "governed" as const,
      policyHash: null,
      workspaceReadOnly: true,
    };
    db.query(
      "INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('ithaca','Voyage',0,0)",
    ).run();
    // Register the production periodic observer: its after(false) kills every
    // temporarily held worker, even when that worker belongs to another turn.
    const scope = createTurnScope(db, {
      brainPath: brain,
      journal,
      connected: () => true,
      changed: () => {},
      space: () => ({ total: 1e12, free: 1e12 }),
    });
    const workerEvents: string[] = [],
      exited = Promise.withResolvers<number>();
    try {
      const restricted = boundary === "mixed" || boundary === "lost";
      if (restricted) {
        const refused = join(brain, "workspaces", "zeus");
        cpSync(f.checkout, refused, { recursive: true });
        writeFileSync(join(refused, ".gitattributes"), "*.md filter=lfs\n");
      }
      await journal.begin("sail", restricted ? codeMetadata : metadata, () => {});
      if (restricted)
        expect(journal.restrictedCheckouts("sail"), "DURABLE_CHECKOUT_RESTRICTION").toEqual([
          "workspaces/zeus",
        ]);
      if (boundary === "lost")
        await journal.writeOperation([
          {
            sql: "DELETE FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?",
            params: ["sail", "workspaces/zeus"],
          },
        ]);
      await journal.begin("other", metadata, () => {});
      await journal.attachWorktree("sail", tree.id);
      for (const id of ["sail", "other"])
        await scope.begin(id, {
          sessionId: "ithaca",
          principalId: "athena",
          origin: "interactive",
          profile: "governed",
          policy: resolveGovernancePolicy({ schema_version: 1 }),
          source: "policy",
          hardTimeoutMs: 3600_000,
          current: () => true,
          stop: () => {},
        });
      scope.workerStarted("other", {
        exited: exited.promise,
        freeze: () => {
          workerEvents.push("freeze");
        },
        resume: () => {
          workerEvents.push("resume");
        },
        kill: () => {
          workerEvents.push("kill");
        },
      } as Parameters<typeof scope.workerStarted>[1]);
      writeFileSync(join(tree.path!, "chart.md"), "Scheria\n");
      writeFileSync(join(brain, "note.md"), "Return to Ithaca\n");
      pool.poolCheckpoint = async () => {
        throw new NativeBrainManagerError("unavailable", "Checkout checkpoint refused", "changing");
      };
      if (boundary === "storage")
        db.exec(
          "CREATE TRIGGER journal.refuse_checkout_failure BEFORE INSERT ON turn_journal_code_failures BEGIN SELECT RAISE(ABORT,'SQLITE_FULL'); END",
        );
      const error = await (
        boundary !== "release" ? journal.finish("sail") : journal.releaseWorktree("sail", tree.id)
      ).then(
        () => undefined,
        (error) => error,
      );
      expect(workerEvents, "CHECKOUT_FAILURE_RESUMES_OTHER_TURNS_WORKER").toEqual([
        "freeze",
        "resume",
      ]);
      expect(error, "CHECKOUT_LOCAL_FAILURE_DOES_NOT_FAIL_SHARED_HOLD").toBeUndefined();
      expect(journal.summary("sail").state, "CHECKOUT_FAILURE_IMMEDIATELY_MARKS_TURN_PARTIAL").toBe(
        "partial",
      );
      expect(
        journal.details("ithaca", "sail")!.codeChanges![0]!.state,
        "CHECKOUT_FAILURE_IMMEDIATELY_MARKS_RECEIPT_PARTIAL",
      ).toBe("partial");
      if (boundary === "release") await journal.finish("sail");
      if (boundary === "storage") {
        db.exec("DROP TRIGGER journal.refuse_checkout_failure");
        expect(
          db.query("SELECT 1 FROM turn_journal_code_failures WHERE turn_id='sail'").get(),
        ).toBeNull();
        expect(
          journal.summary("sail").checkpointFailure,
          "CHECKPOINT_REFUSED_CAUSE_WRITE",
        ).toBeUndefined();
        await journal.finish("other");
        await journal.close();
        journal = open();
        await journal.ready;
        expect(journal.summary("sail").state).toBe("partial");
        expect(journal.summary("sail").checkpointFailure).toBeUndefined();
        expect(journal.summaries(["sail"]).get("sail")?.checkpointFailure).toBeUndefined();
        expect(journal.details("ithaca", "sail")?.summary.checkpointFailure).toBeUndefined();
        return;
      }
      expect(
        journal.summary("sail").checkpointFailure,
        boundary === "lost"
          ? "CHECKPOINT_RESTRICTION_LOST_BEFORE_FINISH"
          : "CHECKOUT_FINAL_REFUSAL_ATTRIBUTION",
      ).toMatchObject({ worktreeId: tree.id, multipleFailures: boundary !== "finish" });
      const details = journal.details("ithaca", "sail")!;
      expect(
        details.changes.map((item) => item.path),
        "CODE_FAILURE_KEEPS_FINAL_NOTE_OBSERVATION",
      ).toEqual(["note.md"]);
      expect(details.changes[0]!.before?.hash, "CODE_FAILURE_KEEPS_NOTE_BEFORE_IMAGE").toBeString();
      expect(details.summary.state).toBe("partial");
      expect(details.codeChanges![0]!.state).toBe("partial");
      expect(details.missing, "CHECKOUT_FAILURE_CAUSE_IS_DURABLE").toContainEqual(
        expect.objectContaining({ reason: expect.stringContaining("Checkout checkpoint refused") }),
      );
      await journal.finish("other");
      expect(journal.summary("other").state, "CODE_FAILURE_DOES_NOT_STOP_OTHER_TURN").toBe(
        "complete",
      );
      const verify = (multipleFailures: boolean, label: string) => {
        const expected = { ...details.summary.checkpointFailure!, multipleFailures };
        expect(journal.summary("sail").checkpointFailure, label).toEqual(expected);
        const history = journal.summaries(["sail", "other"]);
        expect(history.get("sail")?.checkpointFailure, label).toEqual(expected);
        expect(history.get("other")?.checkpointFailure).toBeUndefined();
        expect(journal.details("ithaca", "sail")?.summary.checkpointFailure, label).toEqual(
          expected,
        );
      };
      const restart = async () => {
        await journal.close();
        journal = open();
        await journal.ready;
      };
      if (boundary === "mixed") {
        const path = "workspaces/zeus";
        expect(details.missing.map(({ path }) => path)).toContain(path);
        const { cause } = db
          .query("SELECT cause FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?")
          .get("sail", path) as { cause: string };
        await journal.writeOperation([
          {
            sql: "DELETE FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?",
            params: ["sail", path],
          },
        ]);
        expect(journal.restrictedCheckouts("sail")).not.toContain(path);
        verify(true, "CHECKPOINT_RESTRICTION_LOST");
        const { summary } = db
          .query("SELECT summary FROM turn_journal_turns WHERE turn_id=?")
          .get("sail") as { summary: string };
        expect(JSON.parse(summary).multipleFailures, "CHECKPOINT_RESTRICTION_RETAINED").toBe(true);
        await restart();
        verify(true, "CHECKPOINT_RESTRICTION_LOST_AFTER_RESTART");
        await journal.writeOperation([
          {
            sql: "INSERT INTO turn_journal_code_failures VALUES (?,?,?)",
            params: ["sail", path, cause],
          },
        ]);
      }
      await restart();
      verify(boundary !== "finish", "DURABLE_CHECKOUT_RESTART");
      const original = db
        .query(
          "SELECT checkout,cause FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?",
        )
        .get("sail", referenceWorktreeJournalPath(tree.id, "")) as {
        checkout: string;
        cause: string;
      };
      const replace = async (cause: string) => {
        await journal.writeOperation([
          {
            sql: "INSERT OR REPLACE INTO turn_journal_code_failures VALUES (?,?,?)",
            params: ["sail", original.checkout, cause],
          },
        ]);
      };
      if (boundary === "release") {
        const { summary } = db
          .query("SELECT summary FROM turn_journal_turns WHERE turn_id='sail'")
          .get() as { summary: string };
        const setMarker = (value: string) =>
          journal.writeOperation([
            {
              sql: "UPDATE turn_journal_turns SET summary=? WHERE turn_id=?",
              params: [value, "sail"],
            },
          ]);
        for (const checkoutFailureHash of [null, "truncated"]) {
          await setMarker(JSON.stringify({ ...JSON.parse(summary), checkoutFailureHash }));
          expect(
            journal.summary("sail").checkpointFailure,
            "CHECKPOINT_DAMAGED_BINDING",
          ).toBeUndefined();
        }
        await setMarker(summary);
        verify(true, "CHECKPOINT_RESTORED_BINDING");
      }
      if (boundary === "finish") {
        // Even a marker that originally had no second failure must account
        // for independent evidence added later, as during recovery.
        await journal.writeOperation([
          {
            sql: "INSERT INTO turn_journal_code_failures VALUES (?,?,?)",
            params: ["sail", "workspaces/zeus", original.cause],
          },
        ]);
        verify(true, "CHECKPOINT_REPLAY_ADDITIONAL_CHECKOUT");
        await journal.writeOperation([
          {
            sql: "DELETE FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?",
            params: ["sail", "workspaces/zeus"],
          },
        ]);
        // Same checkout, call site and prose, but a different failure.
        await replace(
          JSON.stringify({ ...JSON.parse(original.cause), errorClass: "StorageError" }),
        );
        verify(true, "CHECKPOINT_OTHER_CAUSE_AT_SAME_ROOT");
        await replace("{malformed");
        verify(true, "CHECKPOINT_UNKNOWN_CAUSE_AT_SAME_ROOT");
      }
      // A prior release failure already set multipleFailures. In the mixed
      // fixture the unrelated checkout remains, but cannot prove this refusal.
      await journal.writeOperation([
        {
          sql: "DELETE FROM turn_journal_code_failures WHERE turn_id=? AND checkout=?",
          params: ["sail", original.checkout],
        },
      ]);
      const verifyLost = () => {
        const label = `CHECKPOINT_DUPLICATE_LOST_${boundary}`;
        const summary = journal.summary("sail");
        expect(summary.state).toBe("partial");
        expect(summary.checkpointFailure, label).toBeUndefined();
        expect(
          journal.summaries(["sail", "other"]).get("sail")?.checkpointFailure,
          label,
        ).toBeUndefined();
        const after = journal.details("ithaca", "sail")!;
        expect(after.summary.checkpointFailure, label).toBeUndefined();
        expect(after.missing.some(({ path }) => path === original.checkout)).toBe(false);
        if (boundary === "mixed")
          expect(after.missing.map(({ path }) => path)).toContain("workspaces/zeus");
      };
      verifyLost();
      await restart();
      verifyLost();
      await replace(original.cause);
      verify(boundary !== "finish", "CHECKPOINT_ORIGINAL_IS_NOT_A_SECOND_FAILURE");
      if (boundary === "finish") {
        await journal.writeOperation([
          {
            sql: "UPDATE turn_journal_code_receipts SET receipt=? WHERE turn_id=?",
            params: ["{malformed", "sail"],
          },
        ]);
        await restart();
        expect(journal.details("ithaca", "sail")!.missing).toContainEqual(
          expect.objectContaining({
            reason: expect.stringContaining("Retained checkout receipt is unusable"),
          }),
        );
        verify(true, "CHECKPOINT_QUARANTINE_IS_INDEPENDENT");
        await restart();
        verify(true, "CHECKPOINT_QUARANTINE_SURVIVES_REOPEN");
      }
      now += 31 * 86400_000;
      await journal.maintain();
      expect(journal.summary("sail").checkpointFailure).toBeUndefined();
      expect(journal.summaries(["sail"]).get("sail")?.checkpointFailure).toBeUndefined();
      expect(journal.details("ithaca", "sail")?.summary.checkpointFailure).toBeUndefined();
    } finally {
      exited.resolve(0);
      await scope.finish("sail");
      await scope.finish("other");
      scope.close();
      await journal.close();
      maintenance.cleanup();
      await native.close();
      db.close();
      f.close();
    }
  });

for (const direction of ["file to directory", "directory to file"] as const)
  test(`receipt captures and restores ${direction} replacements`, () => {
    const f = fixture(),
      path = join(f.checkout, "chart.md"),
      nested = join(path, "route", "raft.md");
    try {
      if (direction === "directory to file") {
        unlinkSync(path);
        mkdirSync(join(path, "route"), { recursive: true });
        writeFileSync(nested, "Ithaca\n");
        git(f.checkout, "add", ".");
        git(f.checkout, "commit", "-qm", "Chart the route");
        rmSync(path, { recursive: true });
        writeFileSync(path, "Scheria\n");
      } else {
        unlinkSync(path);
        mkdirSync(join(path, "route"), { recursive: true });
        writeFileSync(nested, "Scheria\n");
      }
      const receipt = capture(f.checkout);
      expect(receipt.paths, "STRUCTURAL_REPLACEMENT_IS_DELETION_AND_ADDITION").toEqual([
        {
          path: "chart.md",
          kind: direction === "file to directory" ? "deleted" : "added",
          untracked: direction === "directory to file",
        },
        {
          path: "chart.md/route/raft.md",
          kind: direction === "file to directory" ? "added" : "deleted",
          untracked: direction === "file to directory",
        },
      ]);
      expect(
        capture(f.checkout, { ...receipt, operation: "revert", expected_tree: receipt.tree_after })
          .status,
      ).toBe("restored");
      expect(
        readFileSync(direction === "file to directory" ? path : nested, "utf8"),
        "STRUCTURAL_REPLACEMENT_RESTORES_ORIGINAL_BYTES",
      ).toBe("Ithaca\n");
      expect(capture(f.checkout).tree_after, "STRUCTURAL_REPLACEMENT_RESTORES_ORIGINAL_TREE").toBe(
        receipt.tree_before,
      );
    } finally {
      f.close();
    }
  });

test("restoring a file replaced by a directory refuses to remove unrelated directory content", () => {
  const f = fixture(),
    path = join(f.checkout, "chart.md");
  try {
    unlinkSync(path);
    mkdirSync(path);
    writeFileSync(join(path, "raft.md"), "Scheria\n");
    const receipt = capture(f.checkout);
    writeFileSync(join(f.checkout, ".git", "info", "exclude"), "chart.md/cargo.bin\n");
    writeFileSync(join(path, "cargo.bin"), "Keep the cargo\n");
    const result = capture(f.checkout, {
      ...receipt,
      operation: "revert",
      expected_tree: receipt.tree_after,
    });
    expect(result.status, "NONEMPTY_STRUCTURAL_DIRECTORY_REFUSES_REPLACEMENT").toBe("conflict");
    expect(result.currentPreview.diff, "CONFLICT_SHOWS_THE_HIDDEN_CARGO").toContain(
      "+Keep the cargo",
    );
    expect(readFileSync(join(path, "raft.md"), "utf8"), "CONFLICT_CHANGES_NOTHING").toBe(
      "Scheria\n",
    );
    expect(
      readFileSync(join(path, "cargo.bin"), "utf8"),
      "STRUCTURAL_RESTORE_PRESERVES_UNRELATED_BYTES",
    ).toBe("Keep the cargo\n");
  } finally {
    f.close();
  }
});

test("receipt restores a file over an empty replacement directory", () => {
  const f = fixture(),
    path = join(f.checkout, "chart.md");
  try {
    unlinkSync(path);
    mkdirSync(path);
    const receipt = capture(f.checkout);
    expect(receipt.paths).toEqual([{ path: "chart.md", kind: "deleted", untracked: false }]);
    expect(
      capture(f.checkout, { ...receipt, operation: "revert", expected_tree: receipt.tree_after })
        .status,
    ).toBe("restored");
    expect(readFileSync(path, "utf8"), "EMPTY_DIRECTORY_REPLACEMENT_RESTORES_ORIGINAL_FILE").toBe(
      "Ithaca\n",
    );
    expect(capture(f.checkout).tree_after).toBe(receipt.tree_before);
  } finally {
    f.close();
  }
});

function inBrainCodeJournal(capBytes?: number, { hostLayout = false } = {}) {
  const f = fixture(),
    brain = join(f.root, "brain"),
    dbPath = hostLayout ? join(f.root, "volume", "state", "ui.db") : join(f.root, "ui.db"),
    objectsRoot = hostLayout ? `${dbPath}.journal` : join(f.root, "objects");
  mkdirSync(join(brain, "workspaces"), { recursive: true });
  if (hostLayout) {
    for (const place of ["state", "database"])
      mkdirSync(join(f.root, "volume", place), { recursive: true, mode: 0o700 });
    writeFileSync(join(f.root, "volume", "database", "ui.db"), "");
    symlinkSync(join(f.root, "volume", "database", "ui.db"), dbPath);
  }
  const checkout = join(brain, "workspaces", "argo");
  renameSync(f.checkout, checkout);
  const native = createNativeJournalFixture(brain, f.root),
    maintenance = createFixtureMaintenanceHost(brain),
    db = createUiDb(dbPath);
  db.query(
    "INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('ithaca','Voyage',0,0)",
  ).run();
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath,
    objectsRoot,
    capBytes,
    codeChanges: { maintenance },
  });
  return {
    ...f,
    brain,
    dbPath,
    objectsRoot,
    checkout,
    native,
    maintenance,
    db,
    journal,
    async close() {
      await journal.close();
      maintenance.cleanup();
      await native.close();
      db.close();
      f.close();
    },
  };
}
const codeMetadata = {
  sessionId: "ithaca",
  actor: "interactive" as const,
  profile: "governed" as const,
  model: null,
  policyHash: null,
  workspaceReadOnly: false,
  workspacesWritable: true,
};

test("receipt-covered checkout growth pauses the live turn at its byte cap without retaining file bytes", async () => {
  const f = inBrainCodeJournal(),
    events: string[] = [],
    exited = Promise.withResolvers<number>();
  const scope = createTurnScope(f.db, {
    brainPath: f.brain,
    journal: f.journal,
    connected: () => true,
    changed: () => {},
    space: () => ({ total: 1e12, free: 1e12 }),
  });
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    await scope.begin("sail", {
      sessionId: "ithaca",
      principalId: "athena",
      origin: "interactive",
      profile: "governed",
      policy: resolveGovernancePolicy({
        schema_version: 1,
        scope: { max_bytes_written: 16 * 1024 * 1024 },
      }),
      source: "policy",
      hardTimeoutMs: 3600_000,
      current: () => true,
      stop: () => {},
    });
    scope.workerStarted("sail", {
      exited: exited.promise,
      freeze: () => {
        events.push("freeze");
      },
      resume: () => {
        events.push("resume");
      },
      kill: () => {
        events.push("kill");
      },
    } as Parameters<typeof scope.workerStarted>[1]);
    writeFileSync(join(f.checkout, "cargo.bin"), Buffer.alloc(17 * 1024 * 1024, 65));
    await f.journal.observe();
    expect(scope.isPaused("sail"), "EXCLUDED_CHECKOUT_BYTES_ENFORCE_LIVE_SCOPE_CAP").toBe(true);
    expect(events).not.toContain("resume");
    const facts = f.journal.summary("sail").scope!;
    expect(facts.observedBytes).toBe(17 * 1024 * 1024);
    expect(facts.changedPaths, "EXCLUDED_CHECKOUT_PATHS_CHARGE_SCOPE").toBe(1);
    expect(facts.receipts[0]).toMatchObject({
      state: "paused",
      dimension: "turn_bytes",
      cap: 16 * 1024 * 1024,
      count: 17 * 1024 * 1024 + 19,
    });
    expect(
      f.journal.details("ithaca", "sail")!.changes,
      "EXCLUDED_CHECKOUT_CONTENT_IS_NOT_RETAINED",
    ).toEqual([]);
    // A later observation of the unchanged file must not charge its bytes again.
    await f.journal.observe();
    expect(f.journal.summary("sail").scope!.observedBytes).toBe(17 * 1024 * 1024);
  } finally {
    exited.resolve(0);
    await scope.finish("sail");
    scope.close();
    await f.close();
  }
});

import { symlinkSync } from "node:fs";
test("final capture refuses a checkout replaced with a parent symlink and retains no outside endpoint", async () => {
  const f = inBrainCodeJournal();
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    const baseline = f.journal.details("ithaca", "sail")!.codeChanges![0]!;
    renameSync(f.checkout, join(f.brain, "workspaces", "moored"));
    // The parent is itself a valid repository, so following the link would
    // capture unrelated source rather than failing merely for lack of .git.
    cpSync(join(f.brain, "workspaces", "moored", ".git"), join(f.brain, ".git"), {
      recursive: true,
    });
    rmSync(join(f.brain, "workspaces", "moored"), { recursive: true });
    writeFileSync(join(f.brain, "outside.md"), "The Sirens\n");
    symlinkSync("..", f.checkout);
    await f.journal.finish("sail");
    const details = f.journal.details("ithaca", "sail")!;
    expect(details.summary.state, "SYMLINK_CHECKOUT_NEVER_BECOMES_COMPLETE").toBe("partial");
    expect(
      details.codeChanges![0]!.tree_after,
      "SYMLINK_CHECKOUT_RETAINS_ONLY_ADMITTED_ENDPOINT",
    ).toBe(baseline.tree_after);
    expect(details.codeChanges![0]!.paths).toEqual([]);
    expect(details.missing).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining("not a real directory") }),
    );
  } finally {
    await f.close();
  }
});

import * as workerSdk from "@schlessera/brain-host-runtime/internal";
import { spyOn } from "bun:test";
import { listCodeCheckouts } from "../src/brain/code-change-worker.js";
test("checkout discovery mounts only workspaces and cannot read checkpoint root env files", async () => {
  const f = inBrainCodeJournal(),
    original = workerSdk.runMaintenanceWorker;
  writeFileSync(join(f.brain, ".env"), "ARGO_SECRET=the-bow\\n");
  writeFileSync(join(f.brain, ".env.local"), "ARGO_SECRET=the-raft\\n");
  const checkpoint = await f.native.manager.checkpoint("discovery");
  let probes = 0;
  const spy = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(async (input) => {
    probes++;
    const probe = await original({
      ...input,
      command: [
        "/usr/bin/python3",
        "-I",
        "-S",
        "-c",
        "import json,sys; result=[]\nfor path in sys.argv[1:]:\n try:\n  with open(path) as file: file.read(1)\n  result.append(True)\n except OSError: result.append(False)\nprint(json.dumps(result))",
        join(checkpoint.path, ".env"),
        join(checkpoint.path, ".env.local"),
      ],
    });
    expect(probe.exitCode, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout), "DISCOVERY_CANNOT_READ_ROOT_ENV_ALIASES").toEqual([
      false,
      false,
    ]);
    return original(input);
  });
  try {
    expect(await listCodeCheckouts(f.brain, checkpoint.path, f.maintenance)).toEqual([
      "workspaces/argo",
    ]);
    expect(probes).toBe(1);
  } finally {
    spy.mockRestore();
    await f.native.manager.release(checkpoint.id);
    await f.close();
  }
});

test("checkout discovery refuses a symlinked workspaces directory before launch", async () => {
  const f = inBrainCodeJournal(),
    original = workerSdk.runMaintenanceWorker;
  renameSync(join(f.brain, "workspaces"), join(f.brain, "moored"));
  symlinkSync("moored", join(f.brain, "workspaces"));
  const checkpoint = await f.native.manager.checkpoint("discovery"),
    spy = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(original);
  try {
    await expectRejection(
      listCodeCheckouts(f.brain, checkpoint.path, f.maintenance),
      "not a real directory",
    );
    expect(spy, "UNVERIFIED_WORKSPACES_NEVER_REACHES_MAINTENANCE").not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    await f.native.manager.release(checkpoint.id);
    await f.close();
  }
});

test("a worker-forced release capture failure stops only its holding turn and rejects later writes", async () => {
  const f = fixture(),
    brain = join(f.root, "brain"),
    dbPath = join(f.root, "ui.db");
  mkdirSync(brain);
  const native = createNativeJournalFixture(brain, f.root),
    maintenance = createFixtureMaintenanceHost(brain),
    db = createUiDb(dbPath);
  const pool = referencePoolDouble(join(f.root, "pool")),
    source = await pool.poolCreate(crypto.randomUUID(), "source", null, 1024 * 1024);
  cpSync(f.checkout, source.path!, { recursive: true });
  await pool.poolSeal(source.id);
  const tree = await pool.poolCreate(crypto.randomUUID(), "worktree", source.id, 1024 * 1024);
  const unsupported = async () => {
    throw Error("No private reader in this fixture");
  };
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath,
    objectsRoot: join(f.root, "objects"),
    codeChanges: { maintenance },
    referencePool: {
      ...pool,
      poolReadCheckpoint: unsupported,
      poolStatCheckpoint: unsupported,
      poolListCheckpoint: unsupported,
    },
  });
  let current = true,
    stopped = "",
    worker: Awaited<ReturnType<typeof workerSdk.launchMaintenanceWorkerAsync>> | undefined;
  let stdoutDrain: Promise<void> | undefined, stderrDrain: Promise<string> | undefined;
  try {
    await journal.begin(
      "sail",
      { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false },
      (error) => {
        current = false;
        stopped = error.message;
        worker?.kill("SIGKILL");
      },
    );
    await journal.begin(
      "other",
      { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false },
      () => {},
    );
    await journal.attachWorktree("sail", tree.id);
    // The real credential-free worker mutates only this fixture checkout.
    // Its pipe remains open so it can attempt another write unless stop kills it.
    worker = await workerSdk.launchMaintenanceWorkerAsync({
      ...maintenance,
      brainPath: brain,
      credentials: false,
      env: { PATH: "/usr/bin:/bin" },
      readPaths: [tree.path!],
      writeDirectories: [tree.path!],
      tempKind: "git",
      tempDomain: { statePath: join(f.root, "productive-worker.db") },
      command: [
        "/bin/sh",
        "-c",
        'printf unsupported > "$1/.gitmodules"; printf ready; while IFS= read -r command; do printf later > "$1/later.md"; done',
        "odysseus-worker",
        tree.path!,
      ],
    });
    const ready = Promise.withResolvers<string>();
    void worker.exited.then(() =>
      ready.reject(Error("Worker ended before its unsupported-entry write")),
    );
    stdoutDrain = (async () => {
      for await (const chunk of worker!.stdout) ready.resolve(new TextDecoder().decode(chunk));
    })();
    stderrDrain = new Response(worker.stderr).text();
    expect(await ready.promise).toBe("ready");
    await journal.releaseWorktree("sail", tree.id);
    expect(current, "FAILED_RELEASE_ENDS_HOLDING_TURN").toBe(false);
    expect(stopped).toContain("Submodule receipts are unsupported");
    expect(await worker.exited, "FAILED_RELEASE_KILLS_PRODUCTIVE_WORKER").not.toBe(0);
    await worker.input("write again\n");
    await Promise.all([stdoutDrain, stderrDrain]);
    await worker.released();
    expect(
      existsSync(join(tree.path!, "later.md")),
      "ENDED_CODE_TURN_ACCEPTS_NO_LATER_WRITES",
    ).toBe(false);
    expect(journal.summary("sail").state).toBe("partial");
    expect(journal.summary("other").state, "FAILED_RELEASE_LEAVES_OTHER_TURN_USABLE").toBe(
      "recording",
    );
    await journal.finish("sail");
    await journal.finish("other");
  } finally {
    worker?.kill("SIGKILL");
    if (worker) {
      await worker.input("");
      await Promise.allSettled([worker.exited, stdoutDrain, stderrDrain]);
      await worker.released();
    }
    await journal.close();
    maintenance.cleanup();
    await native.close();
    db.close();
    f.close();
  }
});

import { createCodeChangeHistory } from "../src/brain/code-change-history.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
test("code history rejects voice-turn receipts before dispatching a filesystem effect", async () => {
  const f = inBrainCodeJournal(),
    gate = createWriterGate(f.db, f.brain);
  try {
    await f.journal.begin("voice", { ...codeMetadata, actor: "voice" }, () => {});
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("voice");
    let effects = 0;
    const history = createCodeChangeHistory(f.db, {
      brainPath: f.brain,
      journal: f.journal,
      gate,
      lock: createKeyedLock(),
      nativeManager: f.native.client,
      maintenance: f.maintenance,
      boundary: {
        run: async () => {
          effects++;
          return { exitCode: 0, stdout: JSON.stringify({ status: "restored" }), stderr: "" };
        },
      } as unknown as Parameters<typeof createCodeChangeHistory>[1]["boundary"],
      isAuthorized: () => true,
    });
    const id = crypto.randomUUID();
    await expectRejection(
      history.revert(id, "odysseus", "ithaca", "voice", "workspaces/argo"),
      "not available for a user history operation",
      "VOICE_CODE_HISTORY_REFUSES_ORIGINAL_VOICE_TURN",
    );
    expect(effects, "VOICE_CODE_HISTORY_NEVER_DISPATCHES_EFFECT").toBe(0);
    expect(
      f.db.query("SELECT count(*) AS n FROM turn_journal_code_reverts WHERE id=?").get(id),
    ).toEqual({ n: 0 });
    expect(readFileSync(join(f.checkout, "chart.md"), "utf8")).toBe("Scheria\n");
  } finally {
    await gate.settled();
    await f.close();
  }
});

/** A user history over the journal fixture, whose checkout effect is `effect` instead of a worker. */
function userHistory(
  f: ReturnType<typeof inBrainCodeJournal>,
  gate: ReturnType<typeof createWriterGate>,
  effect: () => Promise<object>,
) {
  return createCodeChangeHistory(f.db, {
    brainPath: f.brain,
    journal: f.journal,
    gate,
    lock: createKeyedLock(),
    nativeManager: f.native.client,
    maintenance: f.maintenance,
    boundary: {
      run: async () => ({ exitCode: 0, stdout: JSON.stringify(await effect()), stderr: "" }),
    } as unknown as Parameters<typeof createCodeChangeHistory>[1]["boundary"],
    isAuthorized: () => true,
  });
}

test("expiry keeps only a revert's outcome, and an effect under way keeps its turn", async () => {
  const f = inBrainCodeJournal(6 * 1026 * 1024),
    gate = createWriterGate(f.db, f.brain),
    started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let hold = false;
  const history = userHistory(f, gate, async () => {
    if (hold) {
      started.resolve();
      await release.promise;
    }
    return {
      status: "conflict",
      current: { files: [{ path: "scylla-strait.md" }] },
      currentPreview: { inline: true, diff: "+Scylla waits\n" },
    };
  });
  const row = (id: string) =>
    f.db.query("SELECT state,result FROM turn_journal_code_reverts WHERE id=?").get(id) as {
      state: string;
      result: string;
    };
  const crowd = async (turn: string) => {
    await f.journal.begin(turn, codeMetadata, () => {});
    writeFileSync(join(f.brain, "cargo.bin"), randomBytes(1_000_000));
    await f.journal.finish(turn);
  };
  let applying: Promise<unknown> | undefined;
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("sail");
    const id = crypto.randomUUID(),
      other = crypto.randomUUID(),
      revert = (operation: string) =>
        history.revert(operation, "odysseus", "ithaca", "sail", "workspaces/argo");
    expect(await revert(id)).toMatchObject({ id, status: "conflict" });
    expect(row(id).result, "RESULT_HOLDS_HISTORY_BEFORE_EXPIRY").toContain("Scylla waits");
    hold = true;
    applying = revert(other);
    await started.promise;
    // The applying effect's source turn outlives newer turns; one of those goes first.
    const crowded: string[] = [],
      collected = () => crowded.some((turn) => f.journal.summary(turn).state !== "complete");
    while (crowded.length < 12 && !collected()) {
      crowded.push(`crowd-${crowded.length}`);
      await crowd(crowded.at(-1)!);
    }
    expect(collected(), "THE_CAP_COLLECTED_A_NEWER_TURN").toBe(true);
    expect(f.journal.summary("sail").state, "AN_APPLYING_REVERT_KEEPS_ITS_TURN").toBe("complete");
    release.resolve();
    expect(await applying).toMatchObject({ id: other, status: "conflict" });
    // Stop at the first collection: a later one removes the expired turn itself.
    for (let more = 0; more < 12 && f.journal.summary("sail").state === "complete"; more++)
      await crowd(`more-${more}`);
    expect(f.journal.summary("sail").state, "THE_SETTLED_TURN_EXPIRES").toBe("expired");
    for (const operation of [id, other]) {
      expect(JSON.parse(row(operation).result), "EXPIRY_KEEPS_ONLY_THE_OUTCOME").toEqual({
        id: operation,
        status: "conflict",
      });
      expect(
        history.read(operation, "odysseus", "ithaca", "sail"),
        "THE_ANSWER_SAYS_THE_HISTORY_EXPIRED",
      ).toEqual({
        id: operation,
        status: "conflict",
        error: "The turn's history expired; only this operation's outcome is kept.",
      });
    }
  } finally {
    release.resolve();
    await applying?.catch(() => {});
    await history.close();
    await gate.settled();
    await f.close();
  }
});

test("closing ends a revert that waits for its turn, and settles one already under way", async () => {
  const f = inBrainCodeJournal(),
    gate = createWriterGate(f.db, f.brain, { pollMs: 5 }),
    started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let effects = 0;
  const effect = async () => {
    effects++;
    started.resolve();
    await release.promise;
    return { status: "restored" };
  };
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("sail");
    const select = ["odysseus", "ithaca", "sail"] as const,
      queued = crypto.randomUUID(),
      waiting = userHistory(f, gate, effect),
      turn = await gate.acquire("shared", "a running turn");
    try {
      const refused = waiting.revert(queued, ...select, "workspaces/argo").then(
        () => "settled",
        (error) => String(error),
      );
      expect(waiting.read(queued, ...select), "A_QUEUED_REVERT_READS_AS_WAITING").toEqual({
        id: queued,
        status: "unknown",
        error: "Operation is waiting to start; read this identity again.",
      });
      expect(
        waiting.read(queued, "athena", "ithaca", "sail"),
        "A_QUEUED_REVERT_IS_ITS_OWNERS_ALONE",
      ).toBeNull();
      // The running turn never releases the gate during this close.
      await waiting.close();
      expect(await refused, "CLOSE_ENDS_THE_WAIT").toContain("server_shutdown");
      expect(waiting.read(queued, ...select), "AN_ENDED_WAIT_READS_AS_NOT_STARTED").toBeNull();
    } finally {
      await turn.release();
    }
    expect(effects, "AN_ENDED_WAIT_NEVER_REACHES_THE_CHECKOUT").toBe(0);

    const running = userHistory(f, gate, effect),
      id = crypto.randomUUID(),
      work = running.revert(id, ...select, "workspaces/argo");
    await started.promise;
    let closed = false;
    const closing = running.close().then(() => {
      closed = true;
    });
    await Bun.sleep(20);
    expect(closed, "CLOSE_WAITS_FOR_AN_EFFECT_UNDER_WAY").toBe(false);
    release.resolve();
    await closing;
    expect(await work, "AN_EFFECT_UNDER_WAY_KEEPS_ITS_OUTCOME").toMatchObject({
      id,
      status: "restored",
    });
  } finally {
    release.resolve();
    await gate.settled();
    await f.close();
  }
});

import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
test("large endpoint capture and previous-pack reads yield to the event loop without synchronous pack I/O", async () => {
  const f = inBrainCodeJournal();
  writeFileSync(join(f.checkout, "cargo.bin"), randomBytes(4 * 1024 * 1024));
  let ticks = 0,
    synchronousPackIO = 0;
  const originalWrite = fs.writeSync,
    originalSync = fs.fsyncSync,
    originalRead = fs.readSync;
  const large = (fd: number) => {
    try {
      return fs.fstatSync(fd).size >= 1024 * 1024;
    } catch {
      return false;
    }
  };
  const writeSpy = spyOn(fs, "writeSync").mockImplementation(((
    ...args: Parameters<typeof fs.writeSync>
  ) => {
    if (large(args[0])) synchronousPackIO++;
    return (originalWrite as any)(...args);
  }) as typeof fs.writeSync);
  const syncSpy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (large(fd)) synchronousPackIO++;
    return originalSync(fd);
  });
  const readSpy = spyOn(fs, "readSync").mockImplementation(((
    ...args: Parameters<typeof fs.readSync>
  ) => {
    if (large(args[0])) synchronousPackIO++;
    return (originalRead as any)(...args);
  }) as typeof fs.readSync);
  const timer = setInterval(() => ticks++, 1);
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    const firstTicks = ticks;
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("sail");
    expect(ticks, "LARGE_ENDPOINT_CAPTURE_SERVICES_EVENT_LOOP").toBeGreaterThan(firstTicks);
    expect(synchronousPackIO, "ENDPOINT_PACK_IO_NEVER_BLOCKS_SERVER_LOOP").toBe(0);
    const preview = await f.journal.codePreview("ithaca", "sail", "workspaces/argo");
    expect(preview).toMatchObject({ inline: true, diff: expect.stringContaining("Binary files") });
    expect(synchronousPackIO, "PREVIOUS_PACK_ENCODING_READS_ASYNCHRONOUSLY").toBe(0);
  } finally {
    clearInterval(timer);
    writeSpy.mockRestore();
    syncSpy.mockRestore();
    readSpy.mockRestore();
    await f.close();
  }
});

test("previous packs cross the worker UID boundary over stdin with worker-owned private storage", async () => {
  const f = inBrainCodeJournal(),
    original = workerSdk.runMaintenanceWorker;
  let probes = 0;
  const spy = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(async (input) => {
    if (input.command[4] !== CODE_CHANGE_PROGRAM) return original(input);
    expect(
      input.readPaths?.some((path) => path.startsWith(join(f.root, "objects"))),
      "JOURNAL_STORE_IS_NEVER_A_WORKER_READ_BIND",
    ).toBe(false);
    const command = [...input.command];
    command[4] = command[4]!.replace(
      "previous_pack.seek(0)",
      'assert os.fstat(previous_pack.fileno()).st_uid == os.geteuid(), "PACK_COPY_OWNER_IS_WORKER"\n            assert stat.S_IMODE(os.fstat(previous_pack.fileno()).st_mode) == 0o600, "PACK_COPY_IS_PRIVATE"\n            os.write(2, b"WORKER_OWNS_PIPE_PACK\\n")\n            previous_pack.seek(0)',
    );
    const result = await original({ ...input, command });
    if (result.stderr.includes("WORKER_OWNS_PIPE_PACK")) probes++;
    return result;
  });
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    const pack = f.db
      .query("SELECT pack_hash FROM turn_journal_code_receipts WHERE turn_id='sail'")
      .get() as { pack_hash: string };
    const stored = fs.statSync(join(f.root, "objects", pack.pack_hash));
    expect(stored.mode & 0o777).toBe(0o600);
    expect(fs.statSync(join(f.root, "objects")).mode & 0o777).toBe(0o700);
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("sail");
    expect(
      f.journal.details("ithaca", "sail")!.codeChanges![0]!.state,
      "PIPE_PACK_SUPPORTS_FINAL_CAPTURE",
    ).toBe("complete");
    await f.journal.begin("return", codeMetadata, () => {});
    await f.journal.finish("return");
    expect(f.journal.summary("return").state, "PIPE_PACK_SUPPORTS_LATER_ADMISSION").toBe(
      "complete",
    );
    expect(probes, "WORKER_VERIFIES_PRIVATE_COPY_OWNER_AND_MODE").toBe(3);
    const retained = f.db
      .query("SELECT pack_hash FROM turn_journal_code_receipts WHERE turn_id='return'")
      .get() as { pack_hash: string };
    expect(fs.statSync(join(f.root, "objects", retained.pack_hash)).mode & 0o777).toBe(0o600);
  } finally {
    spy.mockRestore();
    await f.close();
  }
});

for (const shape of ["symlink", "mount point"] as const)
  test(`an unqualified ${shape} workspaces area never invokes Git or blocks a note turn`, async () => {
    const f = inBrainCodeJournal(),
      originalRead = fs.readFileSync;
    let mount: ReturnType<typeof workerSdk.resolveWorkspacesMount>;
    if (shape === "symlink") {
      renameSync(join(f.brain, "workspaces"), join(f.brain, "moored"));
      symlinkSync("moored", join(f.brain, "workspaces"));
      mount = workerSdk.resolveWorkspacesMount(f.brain, undefined, false);
    } else {
      const point = join(f.checkout, "mounted");
      mkdirSync(point);
      const read = spyOn(fs, "readFileSync").mockImplementation(((
        ...args: Parameters<typeof fs.readFileSync>
      ) =>
        args[0] === "/proc/self/mountinfo"
          ? `20 1 0:20 / ${point} rw - tmpfs tmpfs rw\n`
          : (originalRead as any)(...args)) as typeof fs.readFileSync);
      try {
        mount = workerSdk.resolveWorkspacesMount(f.brain, undefined, true);
      } finally {
        read.mockRestore();
      }
    }
    expect(mount.writable).toBe(false);
    const maintenance = workerSdk.runMaintenanceWorker;
    const spy = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(maintenance);
    try {
      const error = await f.journal
        .begin("notes", { ...codeMetadata, workspacesWritable: mount.writable }, () => {})
        .then(
          () => undefined,
          (error) => error,
        );
      expect(error, "UNQUALIFIED_WORKSPACES_DO_NOT_REFUSE_NOTE_ADMISSION").toBeUndefined();
      writeFileSync(join(f.brain, "note.md"), "Return to Ithaca\n");
      await f.journal.finish("notes");
      expect(f.journal.summary("notes").state).toBe("complete");
      expect(spy, "UNQUALIFIED_WORKSPACES_NEVER_RUN_GIT").not.toHaveBeenCalled();
      expect(f.journal.details("ithaca", "notes")!.changes.map((item) => item.path)).toContain(
        "note.md",
      );
    } finally {
      spy.mockRestore();
      await f.close();
    }
  });

test("checkout live scope charges each touched or ignored path its largest after-size once", async () => {
  const f = inBrainCodeJournal(),
    facts: number[] = [];
  const checkpoint = f.native.manager.checkpoint.bind(f.native.manager),
    delta = f.native.manager.delta.bind(f.native.manager);
  const roots = new Map<string, Awaited<ReturnType<typeof checkpoint>>>();
  let touching = false;
  f.native.manager.checkpoint = async (...args) => {
    const root = await checkpoint(...args);
    roots.set(root.id, root);
    return root;
  };
  f.native.manager.delta = async (from, to, signal) => {
    if (!touching) return delta(from, to, signal);
    const before = roots.get(from)!,
      after = roots.get(to)!,
      entries = inventory(after.path);
    // The copied fixture normally omits pure timestamp deltas. Force its send
    // record here while the real checkpoint file retains its unchanged bytes.
    entries.get("workspaces/argo/chart.md")!.identity += ":touched";
    return fixtureDelta({ ...before, entries: inventory(before.path) }, { ...after, entries }, to);
  };
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    f.journal.onObservation((id, value) => {
      if (id === "sail") facts.push(value.observedBytes);
    });
    const chart = join(f.checkout, "chart.md");
    touching = true;
    fs.utimesSync(chart, 1000, 1000);
    await f.journal.observe();
    fs.utimesSync(chart, 2000, 2000);
    await f.journal.observe();
    touching = false;
    mkdirSync(join(f.checkout, "build"));
    const output = join(f.checkout, "build", "raft.bin");
    writeFileSync(output, "cargo");
    await f.journal.observe();
    writeFileSync(output, "rafts");
    await f.journal.observe();
    writeFileSync(output, "rowing");
    await f.journal.observe();
    writeFileSync(output, "raft");
    await f.journal.observe();
    expect(facts, "CHECKOUT_METADATA_CHARGES_LARGEST_SIZE_ONCE_PER_PATH").toEqual([
      7, 7, 12, 12, 13, 13,
    ]);
    expect(f.journal.details("ithaca", "sail")!.changes).toEqual([]);
    await f.journal.finish("sail");
  } finally {
    await f.close();
  }
});

test("a near-ceiling checkout pauses at 16 MiB independently of the default turn byte cap", async () => {
  const f = inBrainCodeJournal(),
    events: string[] = [],
    exited = Promise.withResolvers<number>();
  const scope = createTurnScope(f.db, {
    brainPath: f.brain,
    journal: f.journal,
    connected: () => true,
    changed: () => {},
    space: () => ({ total: 1e12, free: 1e12 }),
  });
  writeFileSync(join(f.checkout, "cargo.bin"), Buffer.alloc(15 * 1024 * 1024, 65));
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    await scope.begin("sail", {
      sessionId: "ithaca",
      principalId: "athena",
      origin: "interactive",
      profile: "governed",
      policy: resolveGovernancePolicy({ schema_version: 1 }),
      source: "policy",
      hardTimeoutMs: 3600_000,
      current: () => true,
      stop: () => {},
    });
    scope.workerStarted("sail", {
      exited: exited.promise,
      freeze: () => {
        events.push("freeze");
      },
      resume: () => {
        events.push("resume");
      },
      kill: () => {
        events.push("kill");
      },
    } as Parameters<typeof scope.workerStarted>[1]);
    writeFileSync(join(f.checkout, "raft.bin"), Buffer.alloc(2 * 1024 * 1024, 66));
    await f.journal.observe();
    expect(scope.isPaused("sail"), "CHECKOUT_CEILING_PAUSES_BEFORE_FINAL_CAPTURE").toBe(true);
    const summary = f.journal.summary("sail").scope!,
      receipt = summary.receipts[0]!;
    expect(summary.limits.turn_bytes).toBe(4 * 1024 ** 3);
    expect(summary.observedBytes).toBe(2 * 1024 * 1024);
    expect(receipt).toMatchObject({
      dimension: "turn_bytes",
      cap: 16 * 1024 * 1024,
      count: 17 * 1024 * 1024 + 19,
      state: "paused",
    });
    expect(receipt.newCap, "FIXED_CHECKOUT_CEILING_CANNOT_BE_EXTENDED").toBeUndefined();
    expect(events).not.toContain("resume");
    expect(
      (
        await scope.decide(
          {
            type: "scope_decision",
            turnId: "sail",
            sessionId: "ithaca",
            eventId: receipt.eventId,
            submissionId: "athena-continue",
            action: "continue",
          },
          true,
        )
      ).state,
    ).toBe("refused");
    expect(
      f.journal.details("ithaca", "sail")!.codeChanges![0]!.state,
      "CEILING_PAUSE_PRECEDES_FINAL_CAPTURE",
    ).toBe("recording");
  } finally {
    exited.resolve(0);
    await scope.finish("sail");
    scope.close();
    await f.close();
  }
});

for (const root of ["brain", "managed"] as const)
  test(`cleanup status counts what an unreleased ${root} code checkpoint holds, until its retry succeeds (#4391)`, async () => {
    const f = inBrainCodeJournal();
    const allowance = 1024 * 1024,
      pool = referencePoolDouble(join(f.root, "pool")),
      source = await pool.poolCreate(crypto.randomUUID(), "source", null, allowance);
    cpSync(f.checkout, source.path!, { recursive: true });
    await pool.poolSeal(source.id);
    const tree = await pool.poolCreate(crypto.randomUUID(), "worktree", source.id, allowance);
    f.db
      .query(
        "INSERT INTO reference_worktrees (id,principal_id,domain,repository,revision,source_root,allowance,state,created_at,accessed_at) VALUES (?,'odysseus','public','file:///fixture/argo.git','main',?,?,'active',0,0)",
      )
      .run(tree.id, source.id, allowance);
    await f.journal.close();
    const unsupported = async () => {
      throw Error("No private reader in this fixture");
    };
    let refuse = false,
      latest = "";
    const nativeManager = f.native.manager,
      release = nativeManager.release.bind(nativeManager),
      checkpoint = nativeManager.checkpoint.bind(nativeManager),
      worker = workerSdk.runMaintenanceWorker,
      held = new Set<string>();
    nativeManager.checkpoint = async (...args) => {
      latest = args[0];
      return checkpoint(...args);
    };
    nativeManager.release = async (...args) => {
      if (refuse && held.has(args[0])) throw Error("Checkout release refused");
      return release(...args);
    };
    const spy = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(async (input) => {
      if (root === "brain" && input.command[4] === CODE_CHANGE_PROGRAM) held.add(latest);
      return worker(input);
    });
    const timers: (() => void)[] = [],
      schedule = globalThis.setTimeout;
    const clock = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      after?: number,
      ...rest: unknown[]
    ) => {
      if (after !== 30_000) return schedule(run, after, ...(rest as []));
      timers.push(run);
      return schedule(() => {}, 0);
    }) as typeof setTimeout);
    const journal = createTurnJournal(f.db, {
      nativeManager,
      brainPath: f.brain,
      dbPath: f.dbPath,
      objectsRoot: f.objectsRoot,
      codeChanges: { maintenance: f.maintenance },
      referencePool: {
        ...pool,
        poolRelease: async (...args) => {
          if (refuse && root === "managed") throw Error("Checkout release refused");
          return pool.poolRelease(...args);
        },
        poolReadCheckpoint: unsupported,
        poolStatCheckpoint: unsupported,
        poolListCheckpoint: unsupported,
      },
    });
    const status = () => journal.cleanupStatus().retained;
    try {
      refuse = root === "brain";
      await journal.begin("sail", codeMetadata, () => {});
      if (root === "managed") {
        await journal.releasesSettled();
        expect(status()).toEqual({ pending: 0, failed: 0, retainedBytes: 0 });
        refuse = true;
        await journal.attachWorktree("sail", tree.id);
        expect(status(), "AN_UNOBSERVED_ROOT_COUNTS_ITS_ALLOWANCE").toEqual({
          pending: 0,
          failed: 1,
          retainedBytes: allowance,
        });
      } else {
        await journal.releasesSettled();
        expect(status(), "NOTHING_IS_REPLACED_YET").toEqual({
          pending: 0,
          failed: 1,
          retainedBytes: 0,
        });
        writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
        unlinkSync(join(f.checkout, "lost.md"));
        await journal.observe();
        await journal.releasesSettled();
        expect(status(), "A_FAILED_CODE_CHECKPOINT_COUNTS_REPLACED_CONTENT").toEqual({
          pending: 0,
          failed: 1,
          retainedBytes: "Ithaca\n".length + "Troy\n".length,
        });
      }
      refuse = false;
      expect(timers.length).toBeGreaterThan(0);
      timers.at(-1)!();
      await journal.releasesSettled();
      expect(status(), "A_RELEASED_CHECKPOINT_COUNTS_NOTHING").toEqual({
        pending: 0,
        failed: 0,
        retainedBytes: 0,
      });
      await journal.finish("sail");
    } finally {
      refuse = false;
      clock.mockRestore();
      spy.mockRestore();
      await journal.close();
      nativeManager.release = release;
      nativeManager.checkpoint = checkpoint;
      f.maintenance.cleanup();
      await f.native.close();
      f.db.close();
      f.close();
    }
  });

test("failed checkout checkpoint releases remain visible and make final close fail", async () => {
  const f = inBrainCodeJournal(),
    release = f.native.manager.release.bind(f.native.manager),
    checkpoint = f.native.manager.checkpoint.bind(f.native.manager);
  const worker = workerSdk.runMaintenanceWorker,
    failed = new Set<string>();
  let latest = "",
    closed = false;
  f.native.manager.checkpoint = async (...args) => {
    latest = args[0];
    return checkpoint(...args);
  };
  f.native.manager.release = async (...args) => {
    if (failed.has(args[0])) throw Error("Checkout release refused");
    return release(...args);
  };
  const spy = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(async (input) => {
    const result = await worker(input);
    if (input.command[4] === CODE_CHANGE_PROGRAM) failed.add(latest);
    return result;
  });
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    await f.journal.idle();
    await f.journal.releasesSettled();
    expect(failed.size).toBe(1);
    expect(
      f.journal.cleanupStatus().retained,
      "FAILED_CODE_RELEASE_IS_VISIBLE_IN_CLEANUP_TOTALS",
    ).toMatchObject({ failed: 1 });
    expect(f.journal.cleanupStatus().lastFailure).toMatchObject({
      checkpointId: [...failed][0],
      cause: expect.stringContaining("Checkout release refused"),
      retrying: true,
    });
    closed = true;
    await expectRejection(
      f.journal.close(),
      "Journal checkpoint cleanup remains incomplete",
      "FAILED_FINAL_CODE_RELEASE_MAKES_CLOSE_FAIL",
    );
  } finally {
    spy.mockRestore();
    f.native.manager.release = release;
    f.native.manager.checkpoint = checkpoint;
    if (!closed) await f.journal.close();
    f.maintenance.cleanup();
    await f.native.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("startup skips malformed ended receipts, records their cause and lets retention continue", async () => {
  const f = inBrainCodeJournal();
  let journal = f.journal;
  try {
    await journal.begin("damaged", codeMetadata, () => {});
    await journal.finish("damaged");
    await journal.begin("healthy", codeMetadata, () => {});
    await journal.finish("healthy");
    await journal.writeOperation([
      {
        sql: "UPDATE turn_journal_code_receipts SET receipt=? WHERE turn_id=?",
        params: ["{malformed", "damaged"],
      },
    ]);
    await journal.close();
    journal = createTurnJournal(f.db, {
      nativeManager: f.native.manager,
      brainPath: f.brain,
      dbPath: f.dbPath,
      objectsRoot: join(f.root, "objects"),
      codeChanges: { maintenance: f.maintenance },
      log: {
        emit() {
          throw Error("Diagnostic sink unavailable");
        },
        enabled: () => true,
      },
    });
    const error = await journal.ready.then(
      () => undefined,
      (error) => error,
    );
    expect(error, "MALFORMED_HISTORICAL_RECEIPT_DOES_NOT_BLOCK_READY").toBeUndefined();
    expect(
      journal.cleanupStatus().lastFailure,
      "MALFORMED_RECEIPT_CAUSE_IS_DURABLE_AND_OWNER_VISIBLE",
    ).toMatchObject({
      kind: "code_receipt_invalid",
      scope: "retained_code_receipt",
      turnId: "damaged",
      checkout: "workspaces/argo",
      errorClass: "code_receipt_malformed",
      cause: "Retained checkout receipt is unusable.",
      callSite: "turn-journal.ready",
      invalidReceipts: 1,
      retrying: false,
    });
    expect(
      f.db.query("SELECT state,failure FROM turn_journal_turns WHERE turn_id='damaged'").get(),
    ).toEqual({ state: "partial", failure: "code_receipt_malformed" });
    expect(journal.details("ithaca", "healthy")!.summary.state).toBe("complete");
    await journal.writeOperation([
      {
        sql: "UPDATE turn_journal_turns SET ended_at=1 WHERE turn_id IN ('damaged','healthy')",
        params: [],
      },
    ]);
    await journal.maintain();
    expect(
      f.db
        .query("SELECT turn_id FROM turn_journal_turns WHERE turn_id IN ('damaged','healthy')")
        .all(),
      "MALFORMED_RECEIPT_CANNOT_BLOCK_RETENTION_SWEEP",
    ).toEqual([]);
    expect(journal.cleanupStatus().lastFailure).toMatchObject({
      turnId: "damaged",
      kind: "code_receipt_invalid",
    });
    await journal.begin(
      "notes",
      { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false },
      () => {},
    );
    await journal.finish("notes");
    expect(journal.summary("notes").state, "RECOVERY_LEAVES_OTHER_TURNS_USABLE").toBe("complete");
  } finally {
    await journal.close();
    f.maintenance.cleanup();
    await f.native.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const step of [
  "recording_receipts",
  "receipt_quarantine",
  "interrupted_turn",
  "interrupted_code_revert",
] as const)
  test(`full journal defers startup ${step} and recovers on the next open with headroom`, async () => {
    const f = inBrainCodeJournal();
    let journal = f.journal;
    const open = (capBytes?: number) =>
      createTurnJournal(f.db, {
        nativeManager: f.native.manager,
        brainPath: f.brain,
        dbPath: f.dbPath,
        objectsRoot: join(f.root, "objects"),
        codeChanges: { maintenance: f.maintenance },
        ...(capBytes === undefined ? {} : { capBytes }),
        log: {
          emit() {
            throw Error("Diagnostic sink unavailable");
          },
          enabled: () => true,
        },
      });
    const receipt = () =>
      f.db.query("SELECT receipt FROM turn_journal_code_receipts WHERE turn_id='sail'").get() as {
        receipt: string;
      } | null;
    try {
      await journal.begin("sail", codeMetadata, () => {});
      await journal.finish("sail");
      await journal.begin(
        "healthy",
        { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false },
        () => {},
      );
      await journal.finish("healthy");
      if (step === "recording_receipts")
        await journal.writeOperation([
          {
            sql: "UPDATE turn_journal_code_receipts SET receipt=json_set(receipt,'$.state','recording') WHERE turn_id='sail'",
          },
        ]);
      if (step === "receipt_quarantine")
        await journal.writeOperation([
          {
            sql: "UPDATE turn_journal_code_receipts SET receipt='{malformed' WHERE turn_id='sail'",
          },
        ]);
      if (step === "interrupted_turn" || step === "interrupted_code_revert")
        expect(
          processAlive(SELF.pid, "retired-owner"),
          "RECOVERY_FIXTURE_HAS_A_DEAD_PROCESS_IDENTITY",
        ).toBe(false);
      if (step === "interrupted_turn")
        await journal.writeOperation([
          {
            sql: "UPDATE turn_journal_turns SET ended_at=NULL,state='recording',pid=?,pid_start='retired-owner' WHERE turn_id='sail'",
            params: [SELF.pid],
          },
        ]);
      if (step === "interrupted_code_revert")
        await journal.writeOperation([
          {
            sql: "INSERT INTO turn_journal_code_reverts(id,principal_id,session_id,turn_id,checkout,state,pid,pid_start) VALUES ('restore','odysseus','ithaca','sail','workspaces/argo','applying',?,'retired-owner')",
            params: [SELF.pid],
          },
        ]);
      const before = receipt();
      await journal.close();
      journal = open(0);
      const failure = await journal.ready.then(
        () => undefined,
        (error) => error,
      );
      expect(failure, "FULL_JOURNAL_RECOVERY_NEVER_REFUSES_READY").toBeUndefined();
      expect(receipt(), "DEFERRED_RECOVERY_NEVER_REWRITES_THE_RECEIPT").toEqual(before);
      expect(
        journal.cleanupStatus().lastFailure,
        "DEFERRED_RECOVERY_CAUSE_IS_DURABLE_AND_OWNER_VISIBLE",
      ).toMatchObject({
        kind: "journal_recovery_deferred",
        scope: "journal_recovery",
        step,
        errorClass: "JournalCapacityError",
        cause: expect.stringContaining("storage cap"),
        callSite: "turn-journal.ready",
        retrying: true,
      });
      expect(
        journal.details("ithaca", "healthy")!.summary.state,
        "ONE_DEFERRED_RECORD_LEAVES_OTHER_HISTORY_READABLE",
      ).toBe("complete");
      if (step === "interrupted_turn")
        expect(
          f.db.query("SELECT ended_at,state FROM turn_journal_turns WHERE turn_id='sail'").get(),
        ).toEqual({ ended_at: null, state: "recording" });
      if (step === "interrupted_code_revert")
        expect(
          f.db.query("SELECT state FROM turn_journal_code_reverts WHERE id='restore'").get(),
        ).toEqual({ state: "applying" });
      await journal.close();
      journal = open();
      await journal.ready;
      if (step === "recording_receipts")
        expect(
          JSON.parse(receipt()!.receipt).state,
          "NEXT_OPEN_RETRIES_RECORDING_RECEIPT_RECOVERY",
        ).toBe("partial");
      if (step === "receipt_quarantine") {
        expect(receipt(), "NEXT_OPEN_RETRIES_RECEIPT_QUARANTINE").toBeNull();
        expect(
          f.db.query("SELECT checkout FROM turn_journal_code_failures WHERE turn_id='sail'").get(),
        ).toEqual({ checkout: "workspaces/argo" });
      }
      if (step === "interrupted_turn")
        expect(
          f.db.query("SELECT ended_at,state FROM turn_journal_turns WHERE turn_id='sail'").get(),
        ).toMatchObject({ ended_at: expect.any(Number), state: "partial" });
      if (step === "interrupted_code_revert")
        expect(
          f.db.query("SELECT state FROM turn_journal_code_reverts WHERE id='restore'").get(),
        ).toEqual({ state: "unknown" });
    } finally {
      await journal.close();
      f.maintenance.cleanup();
      await f.native.close();
      f.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

import { journalDatabasePath } from "../src/db/journal-database.js";
import { JournalCapacityError } from "../src/brain/journal-objects.js";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting.js";
for (const recoverable of [true, false])
  test(`startup receipt recovery defers only known storage refusals: ${recoverable}`, async () => {
    const f = inBrainCodeJournal();
    let journal = f.journal;
    let writer: ReturnType<typeof openSqliteWriter> | undefined,
      intercepted: ReturnType<typeof spyOn> | undefined,
      reached = 0;
    const refusal = recoverable
      ? new JournalStorageUnavailable("Fixture recovery storage is unavailable")
      : new Error("Unexpected recovery failure");
    try {
      await journal.begin("sail", codeMetadata, () => {});
      await journal.finish("sail");
      await journal.writeOperation([
        {
          sql: "UPDATE turn_journal_code_receipts SET receipt=json_set(receipt,'$.state','recording') WHERE turn_id='sail'",
        },
      ]);
      await journal.close();
      writer = openSqliteWriter(f.db, {
        attach: [{ schema: "journal", path: journalDatabasePath(f.dbPath) }],
      });
      const channel = writer.channel.bind(writer);
      intercepted = spyOn(writer, "channel").mockImplementation((module, options, revive) => {
        const real = channel(module, options, revive);
        return {
          ...real,
          call(name, ...args) {
            if (
              name === "statements" &&
              (args[0] as { sql: string }[]).some((entry) =>
                entry.sql.startsWith("UPDATE turn_journal_code_receipts SET receipt="),
              )
            ) {
              reached++;
              return Promise.reject(refusal);
            }
            return real.call(name, ...args);
          },
        };
      });
      journal = createTurnJournal(f.db, {
        nativeManager: f.native.manager,
        brainPath: f.brain,
        dbPath: f.dbPath,
        objectsRoot: join(f.root, "objects"),
        writer,
      });
      const failure = await journal.ready.then(
        () => undefined,
        (error) => error,
      );
      expect(reached, "RECOVERY_STORAGE_REFUSAL_REACHED_THE_WRITE_BOUNDARY").toBe(1);
      if (recoverable) {
        expect(failure, "UNAVAILABLE_RECOVERY_STORAGE_DOES_NOT_REFUSE_READY").toBeUndefined();
        expect(journal.cleanupStatus().lastFailure).toMatchObject({
          step: "recording_receipts",
          errorClass: "JournalStorageUnavailable",
          cause: expect.stringContaining("Fixture recovery storage is unavailable"),
        });
      } else expect(failure, "UNEXPECTED_RECOVERY_FAILURE_IS_NOT_HIDDEN").toBe(refusal);
      expect(
        f.db
          .query(
            "SELECT json_extract(receipt,'$.state') AS state FROM turn_journal_code_receipts WHERE turn_id='sail'",
          )
          .get(),
      ).toEqual({ state: "recording" });
    } finally {
      await journal.close();
      intercepted?.mockRestore();
      await writer?.close();
      f.maintenance.cleanup();
      await f.native.close();
      f.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

for (const stage of ["startup", "history", "capacity", "admission"] as const)
  test(`unusable receipt quarantine protects ${stage}`, async () => {
    const f = inBrainCodeJournal();
    let journal = f.journal;
    const invalid = [
      "{",
      "null",
      "[]",
      '{"paths":null}',
      '{"paths":null,"state":"complete","checkout":"workspaces/argo"}',
      '{"paths":[],"state":1,"checkout":"workspaces/argo"}',
      '{"paths":[],"state":"complete","checkout":null}',
    ];
    let writer: ReturnType<typeof openSqliteWriter> | undefined,
      intercepted: ReturnType<typeof spyOn> | undefined,
      pressure = 0,
      refused = false;
    try {
      for (let index = 0; index < invalid.length; index++) {
        const turn = `damaged-${index}`;
        await journal.begin(turn, codeMetadata, () => {});
        await journal.finish(turn);
      }
      await journal.writeOperation(
        invalid.map((receipt, index) => ({
          sql: "UPDATE turn_journal_code_receipts SET receipt=? WHERE turn_id=?",
          params: [receipt, `damaged-${index}`],
        })),
      );
      await journal.close();
      writer = openSqliteWriter(f.db, {
        attach: [{ schema: "journal", path: journalDatabasePath(f.dbPath) }],
      });
      const channel = writer.channel.bind(writer);
      intercepted = spyOn(writer, "channel").mockImplementation((module, options, revive) => {
        const real = channel(module, options, revive);
        return {
          ...real,
          call(name, ...args) {
            if (pressure > 0 && name === "reserveBatch") {
              pressure--;
              refused = true;
              return Promise.reject(new JournalCapacityError());
            }
            return real.call(name, ...args);
          },
        };
      });
      journal = createTurnJournal(f.db, {
        nativeManager: f.native.manager,
        brainPath: f.brain,
        dbPath: f.dbPath,
        objectsRoot: join(f.root, "objects"),
        codeChanges: { maintenance: f.maintenance },
        writer,
      });
      expect(
        await journal.ready.then(
          () => undefined,
          (error) => String(error),
        ),
        "UNUSABLE_RECEIPTS_ALLOW_READY",
      ).toBeUndefined();
      if (stage === "startup") {
        expect(
          f.db.query("SELECT count(*) AS n FROM turn_journal_code_receipts").get(),
          "STARTUP_QUARANTINES_EVERY_UNUSABLE_RECEIPT",
        ).toEqual({ n: 0 });
        for (const row of f.db.query("SELECT cause FROM turn_journal_code_failures").all() as {
          cause: string;
        }[])
          expect(JSON.parse(row.cause)).toMatchObject({
            checkout: "workspaces/argo",
            callSite: "turn-journal.ready",
            errorClass: "code_receipt_malformed",
            message: "Retained checkout receipt is unusable.",
          });
        expect(f.db.query("SELECT count(*) AS n FROM turn_journal_code_failures").get()).toEqual({
          n: invalid.length,
        });
      } else if (stage === "history") {
        for (let index = 0; index < invalid.length; index++) {
          const history = (() => {
            try {
              return {
                summary: journal.summary(`damaged-${index}`),
                details: journal.details("ithaca", `damaged-${index}`),
              };
            } catch (error) {
              return String(error);
            }
          })();
          expect(
            structuredClone(history),
            "QUARANTINED_RECEIPT_SUMMARY_AND_DETAILS_STAY_READABLE",
          ).toMatchObject({
            summary: { state: "partial" },
            details: {
              summary: { state: "partial" },
              missing: expect.arrayContaining([
                {
                  path: "workspaces/argo",
                  reason: "code_capture_failed: Retained checkout receipt is unusable.",
                },
              ]),
            },
          });
          expect(
            typeof history === "object" && history.details?.codeChanges,
            "QUARANTINED_RECEIPTS_NEVER_REACH_HISTORY_UI",
          ).toBeUndefined();
        }
        for (const cause of ["{", "null", "[]", '{"message":null}']) {
          await journal.writeOperation([
            {
              sql: "UPDATE turn_journal_code_failures SET cause=? WHERE turn_id='damaged-0'",
              params: [cause],
            },
          ]);
          const missing = (() => {
            try {
              return journal.details("ithaca", "damaged-0")!.missing;
            } catch (error) {
              return String(error);
            }
          })();
          expect(missing, "UNUSABLE_FAILURE_CAUSE_IS_READ_DEFENSIVELY").toContainEqual({
            path: "workspaces/argo",
            reason: "code_capture_failed: Retained checkout failure cause is unavailable.",
          });
        }
      } else if (stage === "capacity") {
        await journal.begin(
          "notes",
          { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false },
          () => {},
        );
        pressure = 2;
        writeFileSync(join(f.brain, "note.md"), "Return to Ithaca\n");
        await journal.observe();
        expect(refused, "CAPACITY_TEST_REACHES_REAL_RESERVATION_RETRY").toBe(true);
        const collected = (() => {
          try {
            return journal.summary("damaged-0").state;
          } catch (error) {
            return String(error);
          }
        })();
        expect(collected, "QUARANTINED_RECEIPT_DOES_NOT_BLOCK_CAPACITY_COLLECTION").toBe("expired");
        expect(journal.summary("notes").state, "CAPACITY_RETRY_ACCEPTS_UNRELATED_NOTE_WRITE").toBe(
          "recording",
        );
        await journal.finish("notes");
      } else {
        const error = await journal
          .begin("later", codeMetadata, () => {})
          .then(
            () => undefined,
            (error) => String(error),
          );
        expect(error, "QUARANTINED_PREVIOUS_ENDPOINT_ALLOWS_CODE_ADMISSION").toBeUndefined();
        expect(journal.details("ithaca", "later")!.codeChanges![0]).toMatchObject({
          checkout: "workspaces/argo",
          state: "recording",
        });
        await journal.finish("later");
      }
    } finally {
      await journal.close();
      intercepted?.mockRestore();
      await writer?.close();
      f.maintenance.cleanup();
      await f.native.close();
      f.db.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });

test("checkout ceiling stops when its worker cannot be frozen", async () => {
  const f = inBrainCodeJournal(),
    exited = Promise.withResolvers<number>();
  let stopped = "",
    current = true,
    killed = 0;
  const scope = createTurnScope(f.db, {
    brainPath: f.brain,
    journal: f.journal,
    connected: () => true,
    changed: () => {},
    space: () => ({ total: 1e12, free: 1e12 }),
  });
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    await scope.begin("sail", {
      sessionId: "ithaca",
      principalId: "athena",
      origin: "interactive",
      profile: "governed",
      policy: resolveGovernancePolicy({ schema_version: 1 }),
      source: "policy",
      hardTimeoutMs: 3600_000,
      current: () => current,
      stop: (reason) => {
        stopped = reason;
        current = false;
      },
    });
    scope.workerStarted("sail", {
      exited: exited.promise,
      freeze: () => false,
      resume: () => {},
      kill: () => {
        killed++;
      },
    } as Parameters<typeof scope.workerStarted>[1]);
    writeFileSync(join(f.checkout, "cargo.bin"), Buffer.alloc(17 * 1024 * 1024, 65));
    await f.journal.observe();
    expect(stopped, "UNCONFIRMED_CHECKOUT_FREEZE_STOPS_TURN").not.toBe("");
    expect(killed, "UNCONFIRMED_CHECKOUT_FREEZE_KILLS_WORKER").toBeGreaterThan(0);
    expect(
      f.journal.summary("sail").scope!.receipts[0],
      "UNCONFIRMED_CHECKOUT_FREEZE_NEVER_CLAIMS_PAUSE",
    ).toMatchObject({ frozen: false, state: "stopped" });
  } finally {
    exited.resolve(0);
    await scope.finish("sail");
    scope.close();
    await f.close();
  }
});

test("a throwing capture diagnostic cannot erase the durable checkout cause", async () => {
  const f = inBrainCodeJournal();
  await f.journal.close();
  const journal = createTurnJournal(f.db, {
    nativeManager: f.native.manager,
    brainPath: f.brain,
    dbPath: f.dbPath,
    objectsRoot: join(f.root, "objects"),
    codeChanges: { maintenance: f.maintenance },
    log: {
      emit() {
        throw Error("Diagnostic sink unavailable");
      },
      enabled: () => true,
    },
  });
  try {
    await journal.begin("sail", codeMetadata, () => {});
    writeFileSync(join(f.checkout, ".gitmodules"), "unsupported");
    await journal.finish("sail");
    expect(
      journal.details("ithaca", "sail")!.missing,
      "THROWING_CAPTURE_LOG_PRESERVES_CHECKOUT_CAUSE",
    ).toContainEqual({
      path: "workspaces/argo",
      reason: expect.stringContaining("Submodule receipts are unsupported"),
    });
    expect(journal.summary("sail").state).toBe("partial");
  } finally {
    await journal.close();
    f.maintenance.cleanup();
    await f.native.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const kind of [
  "empty directory",
  "dangling gitfile",
  "invalid HEAD",
  "symlink loop",
  "link through file",
] as const)
  test(`checkout discovery excludes ${kind} using Git's repository predicate`, () => {
    const f = fixture(),
      workspaces = join(f.root, "workspaces"),
      invalid = join(workspaces, "ithaca");
    mkdirSync(invalid, { recursive: true });
    renameSync(f.checkout, join(workspaces, "argo"));
    try {
      if (kind === "symlink loop") symlinkSync(".git", join(invalid, ".git"));
      else if (kind === "link through file") {
        writeFileSync(join(invalid, "marker"), "not a directory");
        symlinkSync("marker/git", join(invalid, ".git"));
      } else if (kind === "dangling gitfile")
        writeFileSync(join(invalid, ".git"), "gitdir: ../missing\n");
      else {
        mkdirSync(join(invalid, ".git"));
        if (kind === "invalid HEAD") writeFileSync(join(invalid, ".git/HEAD"), "not a ref\n");
      }
      const result = Bun.spawnSync(
        ["python3", "-I", "-S", "-c", CODE_CHECKOUT_LIST_PROGRAM, workspaces],
        { env },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(
        JSON.parse(result.stdout.toString()),
        "NON_REPOSITORY_STAYS_IN_ORDINARY_OBSERVATION",
      ).toEqual(["workspaces/argo"]);
    } finally {
      f.close();
    }
  });

for (const kind of ["empty directory", "dangling gitfile"] as const)
  test(`ordinary observation retains files beside ${kind}`, async () => {
    const f = fixture(),
      brain = join(f.root, "brain"),
      dbPath = join(f.root, "ui.db"),
      checkout = join(brain, "workspaces/ithaca");
    mkdirSync(checkout, { recursive: true });
    if (kind === "empty directory") mkdirSync(join(checkout, ".git"));
    else writeFileSync(join(checkout, ".git"), "gitdir: ../missing\n");
    writeFileSync(join(checkout, "chart.md"), "Ithaca\n");
    const native = createNativeJournalFixture(brain, f.root),
      maintenance = createFixtureMaintenanceHost(brain),
      db = createUiDb(dbPath);
    const journal = createTurnJournal(db, {
      nativeManager: native.manager,
      brainPath: brain,
      dbPath,
      objectsRoot: join(f.root, "objects"),
      codeChanges: { maintenance },
    });
    try {
      await journal.begin(
        "sail",
        {
          sessionId: "ithaca",
          actor: "interactive",
          model: null,
          profile: "governed",
          policyHash: null,
          workspacesWritable: true,
        },
        () => {},
      );
      writeFileSync(join(checkout, "chart.md"), "Scheria\n");
      await journal.finish("sail");
      const details = journal.details("ithaca", "sail")!;
      expect(details.summary.state, "NON_REPOSITORY_ADMITTED").toBe("complete");
      expect(details.codeChanges).toBeUndefined();
      expect(
        details.changes.map((item) => item.path),
        "NON_REPOSITORY_RETAINS_ORDINARY_FILE_COVERAGE",
      ).toEqual(["workspaces/ithaca/chart.md"]);
    } finally {
      await journal.close();
      maintenance.cleanup();
      await native.close();
      db.close();
      f.close();
    }
  });

for (const kind of ["unborn checkout", "gitfile"] as const)
  test(`checkout discovery keeps a valid ${kind} as a capture candidate`, () => {
    const f = fixture(),
      workspaces = join(f.root, "workspaces"),
      candidate = join(workspaces, "ithaca");
    mkdirSync(candidate, { recursive: true });
    try {
      if (kind === "unborn checkout") git(candidate, "init", "-q", "-b", "main");
      else {
        renameSync(join(f.checkout, ".git"), join(workspaces, "metadata"));
        writeFileSync(join(candidate, ".git"), "gitdir: ../metadata\n");
      }
      const result = Bun.spawnSync(
        ["python3", "-I", "-S", "-c", CODE_CHECKOUT_LIST_PROGRAM, workspaces],
        { env },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString()), "GIT_REPOSITORIES_REACH_CAPTURE_GUARD").toEqual([
        "workspaces/ithaca",
      ]);
    } finally {
      f.close();
    }
  });

for (const fault of ["capacity", "I/O"] as const)
  test(`shared pack ${fault} refuses writable admission and preserves its cause`, async () => {
    const capBytes = 2 * 1024 * 1024,
      f = inBrainCodeJournal(fault === "capacity" ? capBytes : undefined);
    // Seeded, incompressible cargo makes the real Git pack exceed the shared cap.
    const cargo = Buffer.alloc(3 * 1024 * 1024);
    let seed = 0x6f647973;
    for (let index = 0; index < cargo.length; index++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      cargo[index] = seed & 255;
    }
    writeFileSync(join(f.checkout, "cargo.bin"), cargo);
    const objectsRoot = join(f.root, "objects"),
      heldObjects = join(f.root, "objects-held");
    const original = workerSdk.runMaintenanceWorker;
    let packBytes = 0,
      blocked = false;
    const worker = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(async (input) => {
      const result = await original(input);
      if (input.command[4] === CODE_CHANGE_PROGRAM && result.exitCode === 0) {
        packBytes = Buffer.byteLength(JSON.parse(result.stdout).pack, "base64");
        if (fault === "I/O" && !blocked) {
          renameSync(objectsRoot, heldObjects);
          writeFileSync(objectsRoot, "Ithaca storage unavailable");
          blocked = true;
        }
      }
      return result;
    });
    const restoreObjects = () => {
      if (blocked) {
        unlinkSync(objectsRoot);
        renameSync(heldObjects, objectsRoot);
        blocked = false;
      }
    };
    try {
      const error = await f.journal
        .begin("store-refused", codeMetadata, () => {})
        .then(
          () => undefined,
          (error) => error,
        );
      restoreObjects();
      expect(packBytes, "SHARED_STORE_FAILURE_REACHES_REAL_PACK_RETENTION").toBeGreaterThan(
        capBytes,
      );
      expect(error, "SHARED_PACK_FAILURE_REFUSES_WRITABLE_ADMISSION").toBeInstanceOf(
        fault === "capacity" ? JournalCapacityError : JournalStorageUnavailable,
      );
      const row = f.db
        .query(
          "SELECT cause FROM turn_journal_code_failures WHERE turn_id='store-refused' AND checkout='workspaces/argo'",
        )
        .get() as { cause: string };
      const cause = JSON.parse(row.cause);
      expect(cause, "SHARED_PACK_FAILURE_CAUSE_IS_PRESERVED").toMatchObject({
        checkout: "workspaces/argo",
        callSite: "captureCheckout",
        message: String(fault === "I/O" ? error.cause : error),
      });
      if (fault === "I/O") expect(error.cause).toMatchObject({ code: "ENOTDIR" });
      expect(
        f.db
          .query(
            "SELECT trim(failure) AS failure, ended_at FROM turn_journal_turns WHERE turn_id='store-refused'",
          )
          .get(),
      ).toMatchObject({
        failure: fault === "capacity" ? "journal_capacity" : "journal_unavailable",
        ended_at: expect.any(Number),
      });
      f.journal.evidence("store-refused", () => {});
      expect(
        f.journal.scopeHold("store-refused", 0),
        "SHARED_PACK_FAILURE_LEAVES_NO_ACTIVE_TURN",
      ).toBeUndefined();
      await f.journal.begin(
        "notes-after-refusal",
        { ...codeMetadata, workspacesWritable: false, workspaceReadOnly: true },
        () => {},
      );
      f.journal.evidence("notes-after-refusal", () => {});
      expect(
        f.journal.scopeHold("notes-after-refusal", 0),
        "A_SMALLER_NOTE_TURN_REMAINS_ACTIVE_AND_USABLE",
      ).toMatchObject({ cause: "scope", causeTurnId: "notes-after-refusal" });
      await f.journal.finish("notes-after-refusal");
    } finally {
      worker.mockRestore();
      restoreObjects();
      await f.close();
    }
  });

test("retained pack corruption refuses writable admission with its original read cause", async () => {
  const f = inBrainCodeJournal(),
    original = workerSdk.runMaintenanceWorker;
  let corrupted = false;
  // A swallowed source error can leave stdin open; bound this fixture's worker watchdog.
  const worker = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation((input) =>
    original(
      corrupted && input.command[4] === CODE_CHANGE_PROGRAM
        ? { ...input, timeoutMs: watchdogMs(5_000) }
        : input,
    ),
  );
  try {
    await f.journal.begin("before-corruption", codeMetadata, () => {});
    await f.journal.finish("before-corruption");
    const receipt = f.db
      .query(
        "SELECT pack_hash, json_extract(receipt,'$.state') AS state FROM turn_journal_code_receipts WHERE turn_id='before-corruption' AND checkout='workspaces/argo'",
      )
      .get() as { pack_hash: string; state: string };
    expect(receipt.state).toBe("complete");
    const path = join(f.root, "objects", receipt.pack_hash),
      pack = readFileSync(path),
      length = pack.length;
    pack[0] = pack[0]! ^ 1;
    writeFileSync(path, pack);
    corrupted = true;
    expect(fs.statSync(path).size, "CORRUPTION_PRESERVES_RETAINED_PACK_LENGTH").toBe(length);
    const error = await f.journal
      .begin("after-corruption", codeMetadata, () => {})
      .then(
        () => undefined,
        (error) => error,
      );
    expect(error, "RETAINED_PACK_READ_FAILURE_REFUSES_WRITABLE_ADMISSION").toBeInstanceOf(
      JournalStorageUnavailable,
    );
    expect(error).not.toBeInstanceOf(CheckoutCaptureRefused);
    expect(error.message).toContain("Journal object integrity check failed.");
    expect(error.cause).toMatchObject({ message: "Journal object integrity check failed." });
    const failure = f.db
      .query(
        "SELECT cause FROM turn_journal_code_failures WHERE turn_id='after-corruption' AND checkout='workspaces/argo'",
      )
      .get() as { cause: string };
    const cause = JSON.parse(failure.cause);
    expect(cause.message, "RETAINED_PACK_READ_CAUSE_IS_NOT_REPLACED_BY_WORKER_EXIT").toContain(
      "Journal object integrity check failed.",
    );
    expect(cause.message).not.toContain("maintenance worker failed");
    f.journal.evidence("after-corruption", () => {});
    expect(
      f.journal.scopeHold("after-corruption", 0),
      "CORRUPT_PACK_REFUSAL_LEAVES_NO_ACTIVE_TURN",
    ).toBeUndefined();
    await f.journal.begin(
      "inspect-after-corruption",
      { ...codeMetadata, workspacesWritable: false, workspaceReadOnly: true },
      () => {},
    );
    f.journal.evidence("inspect-after-corruption", () => {});
    expect(
      f.journal.scopeHold("inspect-after-corruption", 0),
      "UNRELATED_NOTE_ADMISSION_SURVIVES_RETAINED_PACK_CORRUPTION",
    ).toMatchObject({ cause: "scope", causeTurnId: "inspect-after-corruption" });
    await f.journal.finish("inspect-after-corruption");
  } finally {
    worker.mockRestore();
    await f.close();
  }
});

test("an early pipeline worker exit keeps a healthy retained pack checkout-local", async () => {
  const f = inBrainCodeJournal();
  let restoreWorker = () => {};
  const cargo = Buffer.alloc(1024 * 1024);
  let seed = 0x6f647973;
  for (let index = 0; index < cargo.length; index++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    cargo[index] = seed & 255;
  }
  writeFileSync(join(f.checkout, "cargo.bin"), cargo);
  try {
    await f.journal.begin("before-pipe-exit", codeMetadata, () => {});
    await f.journal.finish("before-pipe-exit");
    const receipt = f.db
      .query(
        "SELECT pack_hash, json_extract(receipt,'$.state') AS state FROM turn_journal_code_receipts WHERE turn_id='before-pipe-exit' AND checkout='workspaces/argo'",
      )
      .get() as { pack_hash: string; state: string };
    expect(receipt.state).toBe("complete");
    expect(
      fs.statSync(join(f.root, "objects", receipt.pack_hash)).size,
      "HEALTHY_PREVIOUS_PACK_EXCEEDS_PIPE_BUFFER",
    ).toBeGreaterThan(256 * 1024);
    const original = workerSdk.runMaintenanceWorker;
    let epipe = false;
    const worker = spyOn(workerSdk, "runMaintenanceWorker").mockImplementation(async (input) => {
      if (input.command[4] !== CODE_CHANGE_PROGRAM) return original(input);
      if (!input.stdin || typeof input.stdin === "string")
        throw Error("Expected the checkout capture input stream");
      let header = true;
      const sink = new Writable({
        write(_chunk, _encoding, callback) {
          if (header) {
            header = false;
            callback();
            return;
          }
          callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        },
      });
      await pipeline(Readable.from(input.stdin), sink).catch((error) => {
        epipe = error.code === "EPIPE";
      });
      return {
        stdout: "",
        stderr: "Receipt requires an ordinary checkout Git directory\n",
        exitCode: 1,
        killed: false,
      };
    });
    restoreWorker = () => worker.mockRestore();
    const error = await f.journal
      .begin("after-pipe-exit", codeMetadata, () => {})
      .then(
        () => undefined,
        (error) => error,
      );
    expect(epipe, "PIPELINE_EPIPE_EXERCISES_GENERATOR_THROW").toBe(true);
    expect(error, "EARLY_WORKER_EXIT_WITH_HEALTHY_PACK_ADMITS_TURN").toBeUndefined();
    expect(
      f.journal.restrictedCheckouts("after-pipe-exit"),
      "EARLY_WORKER_EXIT_RESTRICTS_ONLY_ITS_CHECKOUT",
    ).toEqual(["workspaces/argo"]);
    const failure = f.db
      .query(
        "SELECT cause FROM turn_journal_code_failures WHERE turn_id='after-pipe-exit' AND checkout='workspaces/argo'",
      )
      .get() as { cause: string };
    const cause = JSON.parse(failure.cause);
    expect(cause.errorClass, "EARLY_WORKER_EXIT_RETAINS_CHECKOUT_REFUSAL_CLASS").toBe(
      "CheckoutCaptureRefused",
    );
    expect(cause.message, "EARLY_WORKER_EXIT_RETAINS_CHECKOUT_STDERR_CAUSE").toContain(
      "Receipt requires an ordinary checkout Git directory",
    );
    expect(cause.message, "TRANSPORT_THROW_NEVER_REPLACES_THE_CHECKOUT_CAUSE").not.toContain(
      "throw",
    );
    await f.journal.finish("after-pipe-exit");
  } finally {
    restoreWorker();
    await f.close();
  }
});

test("the receipt that completed last is the next one's starting tree, whichever turn started first", async () => {
  const f = inBrainCodeJournal();
  const shared = (...turns: string[]) => [
    ...turns.map((turn) => f.journal.summary(turn).sharedAttribution),
    ...turns.map((turn) => f.journal.summaries(turns).get(turn)!.sharedAttribution),
  ];
  try {
    await f.journal.begin("sail", codeMetadata, () => {});
    expect(shared("sail"), "LONE_TURN_IS_NOT_SHARED").toEqual([false, false]);
    await Bun.sleep(2);
    await f.journal.begin("row", codeMetadata, () => {});
    expect(shared("sail", "row"), "OPEN_OVERLAP_IS_SHARED").toEqual([true, true, true, true]);
    writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
    await f.journal.finish("row");
    writeFileSync(join(f.checkout, "raft.md"), "The raft\n");
    await f.journal.finish("sail");
    expect(shared("sail", "row"), "ENDED_OVERLAP_STAYS_SHARED").toEqual([true, true, true, true]);
    await f.journal.begin("rest", codeMetadata, () => {});
    await f.journal.finish("rest");
    expect(
      f.journal.details("ithaca", "rest")!.codeChanges![0]!.paths,
      "LAST_COMPLETED_ENDPOINT_IS_THE_STARTING_TREE",
    ).toEqual([]);
    expect(f.journal.summary("rest").changedFiles).toBe(0);
    expect(shared("rest"), "LATER_TURN_IS_NOT_SHARED").toEqual([false, false]);
    for (const turn of ["sail", "row"])
      expect(
        Object.keys(f.journal.details("ithaca", turn)!.codeChanges![0]!),
        "SHARED_MARK_STAYS_INTERNAL",
      ).not.toContain("shared");
  } finally {
    await f.close();
  }
});

for (const format of ["sha1", "sha256"])
  test(`an unrelated ${format} repository at the same path starts from its own HEAD`, async () => {
    const f = inBrainCodeJournal(),
      other = fixture(format);
    try {
      await f.journal.begin("sail", codeMetadata, () => {});
      writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
      // Larger than a pipe holds: dropping this endpoint pack never fails a capture.
      const wood = new Uint8Array(1024 * 1024);
      for (let at = 0; at < wood.length; at += 65536)
        crypto.getRandomValues(wood.subarray(at, at + 65536));
      writeFileSync(join(f.checkout, "wood.bin"), wood);
      await f.journal.finish("sail");
      const old = f.journal.details("ithaca", "sail")!.codeChanges![0]!;

      // A new history: the fixture's own first commit is the same in every copy.
      rmSync(join(other.checkout, ".git"), { recursive: true });
      git(other.checkout, "init", "--object-format=" + format, "-q", "-b", "main");
      writeFileSync(join(other.checkout, "olive.md"), "Olive tree\n");
      git(other.checkout, "add", ".");
      git(other.checkout, "commit", "-qm", "Plant");
      rmSync(f.checkout, { recursive: true });
      renameSync(other.checkout, f.checkout);
      await f.journal.begin("home", codeMetadata, () => {});
      expect(f.journal.restrictedCheckouts("home"), "REPLACED_CHECKOUT_IS_ADMITTED").toEqual([]);
      writeFileSync(join(f.checkout, "olive.md"), "Olive bed\n");
      await f.journal.finish("home");
      const receipt = f.journal.details("ithaca", "home")!.codeChanges![0]!;
      expect(receipt.paths, "REPLACEMENT_REPORTS_ONLY_ITS_OWN_CHANGES").toEqual([
        { path: "olive.md", kind: "modified", untracked: false },
      ]);
      expect(receipt.tree_before, "REPLACEMENT_STARTS_FROM_ITS_HEAD").toBe(
        git(f.checkout, "rev-parse", "HEAD^{tree}"),
      );

      expect(
        f.journal.details("ithaca", "sail")!.codeChanges,
        "OLD_RECEIPT_STAYS_READABLE",
      ).toEqual([old]);
      const preview = await f.journal.codePreview("ithaca", "sail", "workspaces/argo");
      expect(JSON.stringify(preview), "OLD_RECEIPT_STAYS_PREVIEWABLE").toContain("Scheria");
    } finally {
      other.close();
      await f.close();
    }
  });

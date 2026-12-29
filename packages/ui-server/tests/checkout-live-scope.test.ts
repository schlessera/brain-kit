/** Live size, path counts and Activity hold of a receipt-covered checkout (#4389). */
import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveGovernancePolicy } from "@schlessera/brain-common/internal/governance-policy";
import { git } from "../../core/tests/git-fixture";
import type { ActivityTurnHold } from "@schlessera/brain-ui-sdk/protocol";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createTurnScope, SCOPE_DISCONNECTED_MS } from "../src/brain/turn-scope.js";
import { createFixtureMaintenanceHost } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { referencePoolDouble } from "./helpers/reference-pool-double.js";
import { createTestUiDb } from "./helpers/seed-ui-db.js";

const MIB = 1024 * 1024;
const TRACKED = "Ithaca\n".length + "Troy\n".length;
type Facts = { changedPaths: number; checkoutBytes?: number; observationChangedPaths?: number };

/** One turn over `workspaces/argo`; `prepare` arranges the checkout before the turn starts. */
async function voyage(
  prepare: (checkout: string) => void = () => {},
  {
    connected = () => true,
    now = Date.now,
  }: { connected?: () => boolean; now?: () => number } = {},
) {
  const root = mkdtempSync("/var/tmp/odysseus-checkout-scope-"),
    brain = join(root, "brain"),
    checkout = join(brain, "workspaces", "argo");
  mkdirSync(checkout, { recursive: true });
  git(checkout, "init", "-q", "-b", "main");
  writeFileSync(join(checkout, "chart.md"), "Ithaca\n");
  writeFileSync(join(checkout, "lost.md"), "Troy\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "Set sail");
  const pool = referencePoolDouble(join(root, "pool")),
    source = await pool.poolCreate(crypto.randomUUID(), "source", null, MIB);
  cpSync(checkout, source.path!, { recursive: true });
  await pool.poolSeal(source.id);
  const tree = await pool.poolCreate(crypto.randomUUID(), "worktree", source.id, MIB);
  prepare(checkout);
  const unsupported = async () => {
    throw Error("No private reader in this fixture");
  };
  const native = createNativeJournalFixture(brain, root),
    maintenance = createFixtureMaintenanceHost(brain),
    db = createTestUiDb(join(root, "ui.db"));
  db.query(
    "INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('ithaca','Voyage',0,0)",
  ).run();
  db.query(
    "INSERT INTO reference_worktrees (id,principal_id,domain,repository,revision,source_root,allowance,state,created_at,accessed_at) VALUES (?,'odysseus','public','file:///fixture/argo.git','main',?,?,'active',0,0)",
  ).run(tree.id, source.id, MIB);
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath: join(root, "ui.db"),
    objectsRoot: join(root, "objects"),
    codeChanges: { maintenance },
    referencePool: {
      ...pool,
      poolReadCheckpoint: unsupported,
      poolStatCheckpoint: unsupported,
      poolListCheckpoint: unsupported,
    },
  });
  const scope = createTurnScope(db, {
    brainPath: brain,
    journal,
    connected,
    now,
    changed: () => {},
    space: () => ({ total: 1e12, free: 1e12 }),
  });
  await journal.begin(
    "sail",
    {
      sessionId: "ithaca",
      actor: "interactive",
      profile: "governed",
      model: null,
      policyHash: null,
      workspaceReadOnly: false,
      workspacesWritable: true,
    },
    () => {},
  );
  const facts: Facts[] = [],
    holds: ActivityTurnHold[] = [],
    exited = Promise.withResolvers<number>();
  let current = true,
    stopped = "";
  journal.onObservation((id, value) => void (id === "sail" && facts.push(value)));
  return {
    checkout,
    tree,
    journal,
    scope,
    facts,
    holds,
    write: (path: string, bytes: number | string) =>
      writeFileSync(
        join(checkout, path),
        typeof bytes === "string" ? bytes : Buffer.alloc(bytes, 65),
      ),
    stopped: () => stopped,
    receipt: () => journal.summary("sail").scope!.receipts.at(-1),
    /** The turn's scope with one worker, whose stop answers `frozen`. */
    async worker(frozen: boolean, record = (hold: ActivityTurnHold) => void holds.push(hold)) {
      journal.evidence("sail", record);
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
        freeze: () => frozen,
        resume: () => true,
        kill: () => {},
      } as unknown as Parameters<typeof scope.workerStarted>[1]);
    },
    async close() {
      exited.resolve(0);
      await scope.finish("sail");
      scope.close();
      await journal.close();
      maintenance.cleanup();
      await native.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const stow = (directory: string) => (checkout: string) => {
  mkdirSync(join(checkout, directory), { recursive: true });
  writeFileSync(join(checkout, directory, "cargo.bin"), Buffer.alloc(17 * MIB, 65));
};
for (const [rule, prepare] of [
  [
    ".gitignore",
    (checkout: string) => {
      stow("hold")(checkout);
      writeFileSync(join(checkout, ".gitignore"), "hold/\n");
    },
  ],
  [
    "deck/.gitignore",
    (checkout: string) => {
      stow("deck/hold")(checkout);
      writeFileSync(join(checkout, "deck/.gitignore"), "hold/\n");
    },
  ],
  [
    ".git/info/exclude",
    (checkout: string) => {
      stow("hold")(checkout);
      writeFileSync(join(checkout, ".git/info/exclude"), "hold/\n");
    },
  ],
] as const)
  test(`removing the ${rule} rule over an existing 17 MiB file pauses the turn`, async () => {
    const f = await voyage(prepare);
    try {
      await f.worker(true);
      f.write("chart.md", "Aeolia\n");
      await f.journal.observe();
      expect(f.facts.at(-1)!.checkoutBytes! < 100, "AN_IGNORED_FILE_IS_NOT_COUNTED").toBe(true);
      f.write(rule, "");
      await f.journal.observe();
      expect(
        f.facts.at(-1)!.checkoutBytes,
        "AN_IGNORE_RULE_REMOVED_REVEALS_THE_FILE_IT_COVERED",
      ).toBe(17 * MIB + TRACKED);
      expect(f.scope.isPaused("sail")).toBe(true);
      expect(f.receipt()).toMatchObject({ state: "paused", count: 17 * MIB + TRACKED });
    } finally {
      await f.close();
    }
  });

test("a rule added in the turn hides an untracked file from the live size, and never a tracked one", async () => {
  const f = await voyage((checkout) => writeFileSync(join(checkout, "raft.bin"), "cargo"));
  try {
    f.write("chart.md", "Aeolia\n");
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes).toBe(TRACKED + 5);
    f.write(".gitignore", "*\n");
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes, "A_CAPTURE_WOULD_COUNT_ONLY_TRACKED_FILES").toBe(TRACKED);
    f.write("lost.md", "Troy fell\n");
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes, "A_TRACKED_FILE_COUNTS_WHILE_IGNORED").toBe(TRACKED + 5);
    await f.journal.finish("sail");
    expect(f.journal.details("ithaca", "sail")!.codeChanges![0]!.state).toBe("complete");
  } finally {
    await f.close();
  }
});

test("a new file ignored only through .git/info/exclude stays outside the ceiling", async () => {
  const f = await voyage((checkout) =>
    writeFileSync(join(checkout, ".git/info/exclude"), "*.bin\n"),
  );
  try {
    await f.worker(true);
    f.write("cargo.bin", 17 * MIB);
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes, "THE_EXCLUDE_FILE_HIDES_A_NEW_FILE").toBe(TRACKED);
    expect(f.scope.isPaused("sail")).toBe(false);
    // A .gitignore pattern outranks the exclude file, as in Git.
    f.write(".gitignore", "!cargo.bin\n");
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes, "A_GITIGNORE_OUTRANKS_THE_EXCLUDE_FILE").toBe(
      17 * MIB + TRACKED + 11,
    );
    // The pattern is case-sensitive, as Git is here.
    f.write(".gitignore", "");
    f.write("raft.BIN", "cargo");
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes, "RULES_ARE_CASE_SENSITIVE").toBe(TRACKED + 5);
  } finally {
    await f.close();
  }
});

test("a rule file that is not a readable regular file hides nothing and stops nobody", async () => {
  const f = await voyage((checkout) => {
    writeFileSync(join(checkout, ".gitignore"), "*.bin\n");
    writeFileSync(join(checkout, "cargo.bin"), "cargo");
  });
  try {
    f.write("chart.md", "Aeolia\n");
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes).toBe(TRACKED + 6);
    rmSync(join(f.checkout, ".gitignore"));
    mkdirSync(join(f.checkout, ".gitignore"));
    await f.journal.observe();
    expect(f.facts.at(-1)!.checkoutBytes, "AN_UNUSABLE_RULE_FILE_HIDES_NOTHING").toBe(TRACKED + 5);
    expect(f.journal.summary("sail").state).toBe("recording");
  } finally {
    await f.close();
  }
});

test("a turn paused at the checkout ceiling ends after 30 minutes without a client", async () => {
  let clock = Date.now(),
    connected = true;
  const f = await voyage(undefined, { connected: () => connected, now: () => clock });
  try {
    await f.worker(true);
    f.write("cargo.bin", 17 * MIB);
    await f.journal.observe();
    clock += SCOPE_DISCONNECTED_MS * 2;
    await f.journal.observe();
    expect(f.receipt()!.state, "A_CONNECTED_CLIENT_KEEPS_THE_PAUSE").toBe("paused");
    connected = false;
    await f.journal.observe();
    clock += SCOPE_DISCONNECTED_MS - 1;
    await f.journal.observe();
    expect(f.receipt()!.state).toBe("paused");
    connected = true;
    await f.journal.observe();
    connected = false;
    clock += 1;
    await f.journal.observe();
    expect(f.receipt()!.state, "A_RETURNED_CLIENT_RESTARTS_THE_WAIT").toBe("paused");
    clock += SCOPE_DISCONNECTED_MS;
    await f.journal.observe();
    expect(f.receipt()!.state, "AN_UNANSWERED_CEILING_PAUSE_ENDS").toBe("ended_before_answer");
    expect(f.stopped()).toContain("30 minutes");
  } finally {
    await f.close();
  }
});

test("every receipt's paths stay counted, also after a later receipt no longer has them", async () => {
  const f = await voyage();
  try {
    await f.journal.attachWorktree("sail", f.tree.id);
    writeFileSync(join(f.tree.path!, "chart.md"), "Scheria\n");
    await f.journal.releaseWorktree("sail", f.tree.id);
    writeFileSync(join(f.tree.path!, "chart.md"), "Ithaca\n");
    writeFileSync(join(f.tree.path!, "raft.md"), "The raft\n");
    await f.journal.finish("sail");
    expect(
      f.journal
        .details("ithaca", "sail")!
        .codeChanges!.flatMap((receipt) => receipt.paths.map((item) => item.path)),
    ).toEqual(["raft.md"]);
    expect(f.facts.at(-1)!.changedPaths, "AN_EARLIER_RECEIPT_STAYS_IN_THE_UNION").toBe(2);
  } finally {
    await f.close();
  }
});

test("a worktree whose coverage is withdrawn leaves no counted path", async () => {
  const f = await voyage();
  try {
    await f.journal.attachWorktree("sail", f.tree.id);
    writeFileSync(join(f.tree.path!, "chart.md"), "Scheria\n");
    await f.journal.releaseWorktree("sail", f.tree.id);
    await f.journal.detachWorktree("sail", f.tree.id, false);
    await f.journal.observe();
    expect(f.facts.at(-1)!.changedPaths, "WITHDRAWN_COVERAGE_COUNTS_NOTHING").toBe(0);
  } finally {
    await f.close();
  }
});

test("one tool's change to a covered file is one path of its observation and of its hold", async () => {
  const f = await voyage();
  try {
    await f.worker(true);
    f.write("chart.md", "Scheria\n");
    await f.journal.observe({ turnId: "sail", toolUseId: "loom" });
    expect(f.facts.at(-1)!.observationChangedPaths, "THE_OBSERVATION_COUNTS_A_COVERED_PATH").toBe(
      1,
    );
    expect(f.holds).toHaveLength(1);
    expect(f.holds[0]!.changedPaths, "THE_HOLD_COUNTS_A_COVERED_PATH").toBe(1);
    // The next hold starts again, while the turn's own count goes on.
    await f.journal.observe({ turnId: "sail", toolUseId: "oar" });
    expect(f.facts.at(-1)).toMatchObject({ observationChangedPaths: 0, changedPaths: 1 });
    expect(f.holds[1]!.changedPaths).toBe(0);
  } finally {
    await f.close();
  }
});

for (const [name, frozen, broken] of [
  ["records one hold", true, false],
  ["pauses when the hold cannot be recorded", true, true],
  ["stops an unconfirmed worker when the hold cannot be recorded", false, true],
] as const)
  test(`the checkout ceiling ${name}`, async () => {
    const f = await voyage(undefined, { now: () => 1_000 });
    try {
      await f.worker(
        frozen,
        broken
          ? () => {
              throw new Error("Activity is unavailable");
            }
          : undefined,
      );
      f.write("cargo.bin", 17 * MIB);
      await f.journal.observe({ turnId: "sail", toolUseId: "loom" });
      await f.journal.observe();
      expect(f.receipt(), "THE_RECORD_NEVER_DECIDES_THE_PAUSE").toMatchObject({
        frozen,
        state: frozen ? "paused" : "stopped",
      });
      if (broken) return;
      // The two observations have their own holds; the ceiling adds exactly one.
      const own = f.holds.filter((hold) => hold.requestedAt === 1_000);
      expect(own, "THE_CEILING_RECORDS_ONE_HOLD").toHaveLength(1);
      expect(own[0]).toMatchObject({
        cause: "scope",
        causeTurnId: "sail",
        toolUseId: "loom",
        stoppedAt: 1_000,
        resumedAt: null,
        changedPaths: 1,
      });
    } finally {
      await f.close();
    }
  });

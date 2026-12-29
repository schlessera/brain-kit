import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../core/tests/git-fixture";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createReferenceSources } from "../src/brain/reference-source.js";
import { createReferenceWorktrees } from "../src/brain/reference-worktrees.js";
import { createTurnJournal } from "../src/brain/turn-journal.js";
import { createFixtureMaintenanceHost } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { referencePoolDouble } from "./helpers/reference-pool-double.js";

const ARGO = "https://github.com/odysseus/argo";

/** Real worktree grants over a real journal; only the pool and the network are doubles. */
async function harness(receipts: boolean) {
  const root = mkdtempSync("/var/tmp/odysseus-coverage-"),
    brain = join(root, "brain"),
    dbPath = join(root, "ui.db");
  mkdirSync(brain);
  writeFileSync(join(brain, "note.md"), "Ithaca\n");
  const db = createUiDb(dbPath),
    native = createNativeJournalFixture(brain, root),
    maintenance = createFixtureMaintenanceHost(brain),
    pool = referencePoolDouble(join(root, "pool")),
    unsupported = async () => {
      throw Error("No private reader in this fixture");
    };
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath,
    objectsRoot: join(root, "objects"),
    ...(receipts ? { codeChanges: { maintenance } } : {}),
    referencePool: {
      ...pool,
      poolReadCheckpoint: unsupported,
      poolStatCheckpoint: unsupported,
      poolListCheckpoint: unsupported,
    },
  });
  const sources = createReferenceSources({
    db,
    pool,
    brain: "ithaca-brain",
    credentials: {},
    transport: {
      resolve: async () => ({ ok: true, commit: "1".repeat(40), ref: "refs/heads/main" }),
      async fetch({ root: target }) {
        git(target, "init", "-q", "-b", "main");
        writeFileSync(join(target, "chart.md"), "Ithaca\n");
        git(target, "add", ".");
        git(target, "commit", "-qm", "Set sail");
        return { commit: "1".repeat(40) };
      },
      async checkout() {},
    },
  });
  const hooks: { covered?: () => void; granted?: (path: string) => void } = {};
  const access = pool.poolAccess;
  pool.poolAccess = async (id, generation, signal) => {
    const record = await access(id, generation, signal);
    hooks.granted?.(pool.records.get(id)!.path!);
    return record;
  };
  const worktrees = createReferenceWorktrees({
    db,
    pool,
    sources,
    async coverage(input, signal) {
      const began = await journal.attachWorktree(input.turnId, input.worktreeId, signal);
      hooks.covered?.();
      return began;
    },
    uncovered: (input) => journal.detachWorktree(input.turnId, input.worktreeId, input.reached),
  });
  const principalId = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope",
    ttlSeconds: 86_400,
  }).id;
  const tree = await worktrees.allocate({ principalId, repository: ARGO, revision: "main" });
  const generation = (turnId: string) =>
    worktrees.openGeneration({ principalId, turnId, profile: "governed" });
  const begin = async (turnId: string) => {
    await journal.begin(
      turnId,
      {
        sessionId: "ithaca",
        actor: "interactive",
        profile: "governed",
        model: null,
        policyHash: null,
        workspaceReadOnly: false,
      },
      () => {},
    );
    return generation(turnId);
  };
  return {
    journal,
    hooks,
    tree,
    closeGeneration: (id: string) => worktrees.closeGeneration(id),
    begin,
    generation,
    path: () => pool.records.get(tree.id)!.path!,
    /** Resolves to the refusal, or to undefined when the worktree was granted. */
    grant: (to: { id: string }, current: () => boolean = () => true) =>
      worktrees
        .access({
          worktreeId: tree.id,
          principalId,
          generation: to.id,
          acquisition: { turnId: "sail", current } as never,
        })
        .then(
          () => undefined,
          (error: Error) => error,
        ),
    receipts: () =>
      receipts
        ? (
            db.query("SELECT turn_id FROM turn_journal_code_receipts ORDER BY turn_id").all() as {
              turn_id: string;
            }[]
          ).map((row) => row.turn_id)
        : [],
    async close() {
      await worktrees.close();
      await journal.close();
      maintenance.cleanup();
      await native.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

for (const receipts of [true, false])
  for (const at of ["covered", "granted"] as const)
    test(`a grant refused once ${at} leaves no coverage behind (checkout receipts: ${receipts})`, async () => {
      const f = await harness(receipts);
      try {
        const sail = await f.begin("sail"),
          row = await f.begin("row");
        let current = true;
        f.hooks[at] = () => {
          current = false;
        };
        const refusal = await f.grant(sail, () => current);
        expect(String(refusal), "POST_COVERAGE_CHECK_REFUSES").toContain(
          "acquiring turn is no longer available",
        );
        expect(f.journal.worktrees("sail"), "REFUSED_GRANT_LEAVES_NO_HOLDER").toEqual([]);
        expect(f.receipts(), "REFUSED_GRANT_LEAVES_NO_RECEIPT").toEqual([]);

        f.hooks[at] = undefined;
        expect(await f.grant(row), "ANOTHER_TURN_IS_GRANTED_AT_ONCE").toBeUndefined();
        expect(f.journal.worktrees("row")).toEqual([f.tree.id]);
        await f.journal.finish("sail");
        expect(f.journal.summary("sail"), "REFUSED_TURN_ENDS_WHOLE").toMatchObject({
          state: "complete",
          changedFiles: 0,
        });
        await f.journal.finish("row");
      } finally {
        await f.close();
      }
    });

for (const receipts of [true, false])
  test(`edits made before a grant was withdrawn stay recorded (checkout receipts: ${receipts})`, async () => {
    const f = await harness(receipts);
    try {
      const sail = await f.begin("sail");
      let current = true;
      f.hooks.granted = (path) => {
        writeFileSync(join(path, "chart.md"), "Scheria\n");
        current = false;
      };
      expect(await f.grant(sail, () => current)).toBeDefined();
      expect(f.journal.worktrees("sail"), "EDITED_WORKTREE_KEEPS_ITS_COVERAGE").toEqual([
        f.tree.id,
      ]);
      await f.journal.finish("sail");
      expect(f.journal.summary("sail").changedFiles, "WITHDRAWN_EDIT_IS_COUNTED").toBe(1);
    } finally {
      await f.close();
    }
  });

for (const receipts of [true, false])
  test(`a refused second worker never ends the turn's earlier coverage (checkout receipts: ${receipts})`, async () => {
    const f = await harness(receipts);
    try {
      const first = await f.begin("sail"),
        second = await f.generation("sail");
      expect(await f.grant(first)).toBeUndefined();
      writeFileSync(join(f.path(), "chart.md"), "Scheria\n");
      await f.closeGeneration(first.id);
      let current = true;
      f.hooks.covered = () => {
        current = false;
      };
      expect(await f.grant(second, () => current)).toBeDefined();
      expect(f.journal.worktrees("sail"), "EARLIER_COVERAGE_SURVIVES_A_REFUSAL").toEqual([
        f.tree.id,
      ]);
      await f.journal.finish("sail");
      expect(f.journal.summary("sail").changedFiles, "EARLIER_EDIT_IS_COUNTED").toBe(1);
    } finally {
      await f.close();
    }
  });

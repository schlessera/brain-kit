import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git } from "../../core/tests/git-fixture.js";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter, readSnapshot } from "../src/db/write-worker.js";
import { installFullSyncGuard } from "../src/db/write-worker-guard.js";
import { admitGovernedTurn } from "../src/ws/session-run/admission.js";
import { turnRequest } from "../src/ws/session-run/backend-entry.js";
import { teardownTurn } from "../src/ws/session-run/teardown.js";
import { REFERENCE_BLOB_PROGRAM, parseReferenceBlob } from "../src/brain/reference-blob.js";
import { createReferenceTransport } from "../src/brain/reference-transport.js";
import { attachmentRoot, readVerified, verifyAttachmentFile } from "../src/attachments/files.js";
import { resolveAttachmentRefs } from "../src/attachments/resolve.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { expectRejection } from "./helpers/expect-rejection.js";
import * as writeWorkerProbe from "./fixtures/write-worker-probe.js";

describe("turn runtime overhead optimizations (#6206)", () => {
  test("REFERENCE_BLOB_PROGRAM spawns at most 2 git subprocesses and readBlob omits UMASK shell wrapper", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-refblob6206-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q");
      writeFileSync(join(repo, "log.md"), "Day 1: Left Troy with twelve ships.\n");
      git(repo, "add", "log.md");
      git(repo, "commit", "-q", "-m", "initial");
      const commit = git(repo, "rev-parse", "HEAD");
      const tree = git(repo, "rev-parse", "HEAD^{tree}");

      // Wrap git to count spawns invoked by REFERENCE_BLOB_PROGRAM.
      const countFile = join(root, "git-count");
      const wrapper = join(root, "git-wrap");
      const realGit = Bun.which("git") ?? "/usr/bin/git";
      writeFileSync(wrapper, `#!/bin/sh\necho x >> '${countFile}'\nexec '${realGit}' "$@"\n`, {
        mode: 0o755,
      });

      const py = Bun.spawnSync(
        [
          "python3",
          "-c",
          REFERENCE_BLOB_PROGRAM,
          wrapper,
          repo,
          commit,
          tree,
          "log.md",
          "0",
          "1024",
        ],
        { stderr: "pipe" },
      );
      expect(py.exitCode, py.stderr.toString()).toBe(0);
      const parsed = parseReferenceBlob(py.stdout.toString(), {
        root: repo,
        commit,
        tree,
        path: "log.md",
        offset: 0,
        maximum: 1024,
      });
      expect(Buffer.from(parsed.bytes).toString("utf8")).toBe(
        "Day 1: Left Troy with twelve ships.\n",
      );
      const spawns = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
      expect(spawns, "REFERENCE_BLOB_USES_AT_MOST_TWO_GIT_SPAWNS").toBeLessThanOrEqual(2);

      // Verify readBlob omits the `/bin/sh -c umask 077 && exec "$@"` shell wrapper.
      let seenCommand: readonly string[] | undefined;
      const transport = createReferenceTransport({
        brainPath: root,
        run: async (cmd) => {
          seenCommand = cmd.command;
          return {
            exitCode: 0,
            stdout: py.stdout.toString(),
            stderr: "",
            timedOut: false,
            killed: false,
          };
        },
      });
      await transport.readBlob!({
        root: repo,
        commit,
        tree,
        path: "log.md",
        offset: 0,
        maximum: 1024,
      });
      expect(seenCommand?.[0], "READ_BLOB_SKIPS_UMASK_SHELL_WRAPPER").not.toBe("/bin/sh");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verifyAttachmentFile enforces streaming integrity/containment and readVerified returns zero-copy view", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-att6206-"));
    try {
      const attRoot = await attachmentRoot(root);
      const fileId = "11111111-1111-4111-8111-111111111111";
      const dir = join(attRoot, fileId);
      mkdirSync(dir, { recursive: true });
      // > 64 KiB payload to exercise multi-chunk streaming verification and unpooled buffer allocation.
      const data = Buffer.from("Odysseus chart of the Aegean sea.\n".repeat(4096));
      const sha256 = createHash("sha256").update(data).digest("hex");
      const filePath = join(dir, "chart.txt");
      writeFileSync(filePath, data);
      const row = {
        file_id: fileId,
        stored_name: "chart.txt",
        incoming_name: "chart.txt",
        bytes: data.length,
        sha256,
        media_type: "text/plain",
        kind: "text" as const,
        reader: "text" as const,
        state: "stored" as const,
        draft_id: "draft-1",
        created_at: 1000,
        track_rejected: 0 as const,
        track_json: null,
        ever_referenced: 1 as const,
        unreferenced_since: null,
      };

      // Streaming verifyAttachmentFile accepts valid multi-chunk file.
      expect(await verifyAttachmentFile(attRoot, row), "VERIFY_STREAMING_VALID").toEqual({
        ok: true,
      });

      // Containment checks: traversal, dotfile, invalid UUID, symlinked file, symlinked dir.
      expect(
        await verifyAttachmentFile(attRoot, { ...row, stored_name: "../escape.txt" }),
        "VERIFY_REFUSES_TRAVERSAL",
      ).toEqual({ ok: false, reason: "changed" });
      expect(
        await verifyAttachmentFile(attRoot, { ...row, stored_name: ".hidden" }),
        "VERIFY_REFUSES_HIDDEN",
      ).toEqual({ ok: false, reason: "changed" });
      expect(
        await verifyAttachmentFile(attRoot, { ...row, file_id: "not-a-uuid" }),
        "VERIFY_REFUSES_INVALID_UUID",
      ).toEqual({ ok: false, reason: "changed" });

      const outside = join(root, "outside.txt");
      writeFileSync(outside, data);
      symlinkSync(outside, join(dir, "link.txt"));
      expect(
        await verifyAttachmentFile(attRoot, { ...row, stored_name: "link.txt" }),
        "VERIFY_REFUSES_SYMLINK_FILE",
      ).toEqual({ ok: false, reason: "changed" });

      const linkFileId = "22222222-2222-4222-8222-222222222222";
      const outsideDir = join(root, "outside-dir");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "chart.txt"), data);
      symlinkSync(outsideDir, join(attRoot, linkFileId));
      expect(
        await verifyAttachmentFile(attRoot, { ...row, file_id: linkFileId }),
        "VERIFY_REFUSES_SYMLINK_DIR",
      ).toEqual({ ok: false, reason: "changed" });

      // Integrity checks: hash mismatch, truncated file, grown file, missing file.
      expect(
        await verifyAttachmentFile(attRoot, { ...row, sha256: "0".repeat(64) }),
        "VERIFY_REFUSES_BAD_HASH",
      ).toEqual({ ok: false, reason: "changed" });
      expect(
        await verifyAttachmentFile(attRoot, { ...row, bytes: data.length - 1 }),
        "VERIFY_REFUSES_SIZE_MISMATCH",
      ).toEqual({ ok: false, reason: "changed" });
      expect(
        await verifyAttachmentFile(attRoot, { ...row, stored_name: "absent.txt" }),
        "VERIFY_REPORTS_MISSING",
      ).toEqual({ ok: false, reason: "missing" });

      // Zero-copy readVerified returns a Uint8Array view directly over the +1 sentinel buffer.
      const verified = await readVerified(root, row);
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.bytes.byteLength).toBe(data.length);
        expect(verified.bytes.buffer.byteLength, "READ_VERIFIED_ZERO_COPY_VIEW").toBe(
          data.length + 1,
        );
        expect(Buffer.from(verified.bytes).equals(data)).toBe(true);
      }

      const resolved = await resolveAttachmentRefs(
        root,
        {
          attachments: () => new Map([[fileId, row]]),
          attachmentRef: () => true,
          photos: () => [],
          sheets: () => [],
          photoSetsUnchanged: () => true,
        },
        [{ fileId, kind: "attachment" as const }],
        { draftId: "draft-1" },
      );
      expect(resolved).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("brain/application.ts never imports @schlessera/brain/internal on write/edit and imports it outside BRAIN_LOCK_KEY on update", () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-app6206-"));
    try {
      const program = `
        import { mock } from "bun:test";
        let imports = 0;
        let lockHeld = false;
        let importedWhileLocked = false;
        mock.module("@schlessera/brain/internal", () => {
          imports++;
          if (lockHeld) importedWhileLocked = true;
          return {
            updateDocument(raw, fields) {
              return raw + "\\n<!-- updated:" + (fields.summary ?? "") + " -->\\n";
            },
            relevanceOnArchive() {
              return undefined;
            },
          };
        });
        const { createBrainApplication, contentHash } = await import(${JSON.stringify(
          resolve(import.meta.dir, "../src/brain/application.ts"),
        )});
        const apply = createBrainApplication({
          root: ${JSON.stringify(root)},
          turnId: "turn-app-6206",
          principalId: "odysseus",
          signal: new AbortController().signal,
          policy: {
            autoAllowed: ["write", "edit", "update"],
            available: ["write", "edit", "update"],
            lock: {
              async withLock(_key, fn) {
                lockHeld = true;
                try {
                  return await fn();
                } finally {
                  lockHeld = false;
                }
              },
            },
          },
          isAuthorized: () => true,
          record: () => "rec-1",
          approve: async () => true,
          planner: {
            async planAdd() { throw new Error("unused"); },
            async index() {},
          },
        });
        const r1 = await apply({
          principalId: "odysseus",
          turnId: "turn-app-6206",
          input: {
            operation: "write",
            path: "notes/voyage.md",
            expectedBaseHash: null,
            content: "---\\ntitle: Voyage\\ntype: note\\nstatus: active\\ncreated: 2026-07-12\\nupdated: 2026-07-12\\n---\\n\\nLeft Troy.\\n",
          },
        });
        const afterWrite = imports;
        const h1 = contentHash("---\\ntitle: Voyage\\ntype: note\\nstatus: active\\ncreated: 2026-07-12\\nupdated: 2026-07-12\\n---\\n\\nLeft Troy.\\n");
        const r2 = await apply({
          principalId: "odysseus",
          turnId: "turn-app-6206",
          input: {
            operation: "edit",
            path: "notes/voyage.md",
            expectedBaseHash: h1,
            old_string: "Left Troy.",
            new_string: "Passed Circe.",
          },
        });
        const afterEdit = imports;
        const h2 = contentHash("---\\ntitle: Voyage\\ntype: note\\nstatus: active\\ncreated: 2026-07-12\\nupdated: 2026-07-12\\n---\\n\\nPassed Circe.\\n");
        const r3 = await apply({
          principalId: "odysseus",
          turnId: "turn-app-6206",
          input: {
            operation: "update",
            path: "notes/voyage.md",
            expectedBaseHash: h2,
            summary: "Arriving in Ithaca",
          },
        });
        console.log(JSON.stringify({
          ok: [r1.ok, r2.ok, r3.ok],
          afterWrite,
          afterEdit,
          afterUpdate: imports,
          importedWhileLocked,
        }));
      `;
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--preload",
          resolve(import.meta.dir, "../../../scripts/test-network-child-preload.ts"),
          "-e",
          program,
        ],
        { cwd: import.meta.dir, env: { PATH: "/usr/bin:/bin" }, timeout: watchdogMs(30_000) },
      );
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      const out = JSON.parse(child.stdout.toString());
      expect(out.ok).toEqual([true, true, true]);
      expect(out.afterWrite, "WRITE_SKIPS_CORE_IMPORT").toBe(0);
      expect(out.afterEdit, "EDIT_SKIPS_CORE_IMPORT").toBe(0);
      expect(out.afterUpdate, "UPDATE_IMPORTS_CORE").toBeGreaterThanOrEqual(1);
      expect(out.importedWhileLocked, "CORE_IMPORTED_OUTSIDE_BRAIN_LOCK").toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("processLiveness short-circuits SELF without reading /proc/stat", () => {
    const owner = "@schlessera/brain-host-runtime/internal/proc-identity";
    const program = `
      import { mock } from "bun:test";
      import * as realOwner from ${JSON.stringify(owner)};
      const origReadProcStat = realOwner.readProcStat;
      let calls = 0;
      const real = origReadProcStat(process.pid);
      mock.module(${JSON.stringify(owner)}, () => ({
        ...realOwner,
        readProcStat(pid, task) {
          calls++;
          return origReadProcStat(pid, task);
        },
      }));
      const { processLiveness, SELF } = await import(${JSON.stringify(
        resolve(import.meta.dir, "../src/brain/process-identity.ts"),
      )});
      const callsAfterInit = calls;
      const alive = processLiveness(SELF.pid, SELF.start);
      const callsAfterSelf = calls;
      const mismatch = processLiveness(SELF.pid, "0");
      const callsAfterMismatch = calls;
      console.log(JSON.stringify({ alive, mismatch, selfReads: callsAfterSelf - callsAfterInit, mismatchReads: callsAfterMismatch - callsAfterSelf, hasStart: SELF.start === real.start }));
    `;
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--preload",
        resolve(import.meta.dir, "../../../scripts/test-network-child-preload.ts"),
        "-e",
        program,
      ],
      { cwd: import.meta.dir, env: { PATH: "/usr/bin:/bin" }, timeout: watchdogMs(30_000) },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const out = JSON.parse(child.stdout.toString());
    expect(out.hasStart).toBe(true);
    expect(out.alive, "SELF_LIVENESS_TRUE").toBe(true);
    expect(out.selfReads, "SELF_LIVENESS_SKIPS_PROC_STAT").toBe(0);
    expect(out.mismatch, "MISMATCHED_START_RETURNS_FALSE").toBe(false);
    expect(out.mismatchReads, "MISMATCHED_START_READS_PROC_STAT").toBe(1);
  });

  test("write-worker full-sync guard skips redundant PRAGMAs on clean commits while still refusing lowered, prepared, or attached synchronous", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-ww6206-"));
    try {
      const dbPath = join(root, "ui.db");
      const raw = createUiDb(dbPath);
      raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      raw.exec("CREATE TABLE ww_probe (x TEXT)");
      const pragmaQueries: string[] = [];
      const origQuery = raw.query.bind(raw);
      raw.query = ((sql: string) => {
        if (/^\s*PRAGMA\b/i.test(sql)) pragmaQueries.push(sql);
        return origQuery(sql);
      }) as typeof raw.query;
      const guard = installFullSyncGuard(raw, ["main"]);
      pragmaQueries.length = 0;

      // Clean transaction + post-call assertFull: ZERO PRAGMA queries!
      const cleanTx = raw.transaction(() => {
        raw.query("INSERT INTO ww_probe VALUES (?)").run("clean-1");
      });
      cleanTx.immediate();
      guard.assertFull();
      expect(pragmaQueries, "FULL_SYNC_GUARD_CLEAN_COMMIT_ZERO_PRAGMAS").toEqual([]);

      // Lowered synchronous via exec before transaction -> refuses and rolls back.
      const loweredTx = raw.transaction(() => {
        raw.query("INSERT INTO ww_probe VALUES ('bad')").run();
      });
      raw.exec("PRAGMA synchronous = NORMAL");
      expect(() => loweredTx.immediate(), "FULL_SYNC_GUARD_REFUSES_LOWERED_TX").toThrow(
        "SQLITE_WRITE_BELOW_FULL",
      );
      guard.restoreFull();

      // Pre-prepared PRAGMA statement -> SQLite lowers synchronous on prepare/run; guard catches immediately.
      const preparedLower = raw.prepare("PRAGMA synchronous = NORMAL");
      preparedLower.run();
      const preparedTx = raw.transaction(() => {
        raw.query("INSERT INTO ww_probe VALUES ('bad-prep')").run();
      });
      expect(() => preparedTx.immediate(), "FULL_SYNC_GUARD_REFUSES_PREPARED_LOWER").toThrow(
        "SQLITE_WRITE_BELOW_FULL",
      );
      guard.restoreFull();

      // Re-invoking an already-prepared PRAGMA statement after clean commits still triggers re-verification!
      pragmaQueries.length = 0;
      cleanTx.immediate();
      guard.assertFull();
      expect(pragmaQueries, "FULL_SYNC_GUARD_STILL_CLEAN_AFTER_RESTORE").toEqual([]);
      preparedLower.run();
      expect(() => preparedTx.immediate(), "FULL_SYNC_GUARD_REFUSES_REUSED_PREPARED_LOWER").toThrow(
        "SQLITE_WRITE_BELOW_FULL",
      );
      guard.restoreFull();
      preparedLower.finalize();

      // Prepared ATTACH executed via Symbol.iterator (for..of) or raw() must also re-verify attached schemas.
      const auxPath = join(root, "aux.db");
      const preparedAttach = raw.prepare(`ATTACH DATABASE '${auxPath}' AS aux`);
      for (const _row of preparedAttach) {
        // Consume via Symbol.iterator without calling .run()/.iterate().
      }
      preparedAttach.finalize();
      const preparedAuxLower = raw.prepare('PRAGMA "aux".synchronous = OFF');
      preparedAuxLower.raw();
      preparedAuxLower.finalize();
      const auxTx = raw.transaction(() => {
        raw.query("INSERT INTO ww_probe VALUES ('bad-aux')").run();
      });
      expect(() => auxTx.immediate(), "FULL_SYNC_GUARD_REFUSES_ITERATED_ATTACH_LOWER").toThrow(
        "SQLITE_WRITE_BELOW_FULL",
      );
      guard.restoreFull();
      raw.exec('DETACH DATABASE "aux"');

      // Lazy ATTACH DATABASE iterator created BEFORE an intervening clean commit and stepped AFTER
      // must mark schemasDirty on .next() so subsequent PRAGMA on the new schema cannot escape (#6206).
      const lazyAttach = raw.prepare(`ATTACH DATABASE '${auxPath}' AS aux2`);
      const lazyAttachIter = lazyAttach.iterate();
      // Intervening clean tx clears schemasDirty before lazyAttachIter.next() actually attaches aux2.
      cleanTx.immediate();
      guard.assertFull();
      lazyAttachIter.next();
      lazyAttach.finalize();
      raw.exec('PRAGMA "aux2".synchronous = OFF');
      expect(() => auxTx.immediate(), "FULL_SYNC_GUARD_REFUSES_LAZY_ATTACH_STEP").toThrow(
        "SQLITE_WRITE_BELOW_FULL",
      );
      guard.restoreFull();
      raw.exec('DETACH DATABASE "aux2"');

      raw.close();

      // Off-loop write worker thread still enforces FULL and catches lowered commits.
      const workerDb = createUiDb(join(root, "worker.db"));
      const writer = openSqliteWriter(workerDb);
      try {
        const ch = writer.channel(writeWorkerProbe, { table: "odysseus_log" });
        await ch.ready;
        await ch.call("log", "worker-ok");
        await expectRejection(
          ch.call("lowered", "Calypso"),
          "SQLITE_WRITE_BELOW_FULL",
          "WRITE_WORKER_STILL_REFUSES_LOWERED",
        );
      } finally {
        await writer.close();
        workerDb.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("admitGovernedTurn reuses budgets.begin() receipt in turnRequest and overlaps independent startup/teardown awaits", async () => {
    // 1. Barrier test proving openGeneration/referenceTools.begin overlaps with scope.begin,
    //    AND turnRequest reuses held.admissionBudget without calling budgets.receipt().
    const refEntered = Promise.withResolvers<void>();
    const scopeEntered = Promise.withResolvers<void>();
    let receiptCalls = 0;
    const budgetReceipt = {
      turnId: "turn-overlap-1",
      sessionId: null,
      coverage:
        "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered" as const,
      scopes: [
        {
          scope: "turn" as const,
          legacyRuns: 0,
          costUsd: 0,
          tokens: 0,
          unknownRuns: 0,
          warnUsd: 2,
          blockUsd: 5,
          blockTokens: 1_000_000,
          warning: false,
          blocked: false,
        },
      ],
      warnings: [],
    };
    const run = {
      slot: { initial: {}, firstTurnId: "turn-overlap-1" },
      host: {
        log: { emit() {} },
        governedTurns: {
          async begin() {
            return {
              sandbox: { profile: "strict", areas: [], noteFacts: {} },
              policy: { hash: "h1", source: "default", policy: { budgets: {} } },
              async end() {
                return { quarantined: [] };
              },
            };
          },
        },
        budgets: {
          async begin() {
            return budgetReceipt;
          },
          receipt() {
            receiptCalls++;
            return budgetReceipt;
          },
          end() {},
        },
        referenceTools: {
          async begin() {
            refEntered.resolve();
            await scopeEntered.promise;
            return { public: "/pub", private: "/priv" };
          },
          end() {},
        },
        scope: {
          async begin() {
            scopeEntered.resolve();
            await refEntered.promise;
          },
          async finish() {
            return true;
          },
        },
        dialogue: { retireTurn() {} },
        turnTimeoutMs: 60_000,
        isPrincipalAuthorized: () => true,
      },
      turn: { turnId: "turn-overlap-1", sessionId: null, principalId: "odysseus" },
      backend: { id: "claude" },
      current: { attachments: [], authorization: { valid: true, expiresAt: Date.now() + 60_000 } },
      turnId: "turn-overlap-1",
      abortController: new AbortController(),
      timeoutHandle: setTimeout(() => {}, 0),
      billing: undefined,
      failureRecording: { async finish() {} },
      recorder: undefined,
      workerIdentity: undefined,
      origin: "interactive" as const,
      profileId: undefined,
      resumeId: undefined,
      startedAt: Date.now(),
      mainModel: null,
      stops: {},
      budgetWrites: new Set(),
      held: { referenceViews: null, referenceTurn: false, enteredBackend: false },
    };
    clearTimeout(run.timeoutHandle);

    // If referenceTools.begin and scope.begin ran serially, this await would deadlock!
    await admitGovernedTurn(run as never);
    const req = turnRequest(run as never, "Sail home", {} as never);
    expect(receiptCalls, "TURN_REQUEST_REUSES_ADMISSION_BUDGET_WITHOUT_RECEIPT_QUERY").toBe(0);
    // #5696: the host passes no SDK budget; its own mid-turn block is the USD stop.
    expect(req.maxBudgetUsd, "HOST_PASSES_NO_SDK_BUDGET").toBeUndefined();

    // 2. Barrier test proving teardownTurn overlaps closeGeneration, governedHold.end(), and shares.end().
    const wtEntered = Promise.withResolvers<void>();
    const govEntered = Promise.withResolvers<void>();
    const shareEntered = Promise.withResolvers<void>();
    const teardownRun = {
      ...run,
      slot: {
        ...run.slot,
        releaseActive() {},
      },
      host: {
        ...run.host,
        referenceWorktreeGenerations: new Map(),
        referenceWorktrees: {
          async retireGeneration() {},
          async closeGeneration() {
            wtEntered.resolve();
            await Promise.all([govEntered.promise, shareEntered.promise]);
          },
          async reconcile() {},
        },
        inboxTools: {
          shares: {
            async end() {
              shareEntered.resolve();
              await Promise.all([wtEntered.promise, govEntered.promise]);
            },
          },
        },
      },
      held: {
        ...run.held,
        egressSettled: true,
        journalFinished: true,
        worktreeGenerationRetired: true,
        worktreeGeneration: { id: "gen-1", path: "/wt" },
        governedHold: {
          sandbox: { profile: "strict" },
          async end() {
            govEntered.resolve();
            await Promise.all([wtEntered.promise, shareEntered.promise]);
            return { quarantined: [] };
          },
        },
      },
    };
    await teardownTurn(
      teardownRun as never,
      {
        lifecycle: "success",
        work: "completed",
        recorder: "success",
        cancelledBeforeStart: false,
        revoked: false,
      } as never,
    );
  });

  test("writer-gate checkPeerFolderPlans uses read-connection fast-path without worker tx when pending is empty", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-gate6206-"));
    try {
      mkdirSync(join(root, "notes"), { recursive: true });
      const raw = createUiDb(":memory:");
      let immediateTx = 0;
      const db = new Proxy(raw, {
        get(target, prop) {
          if (prop === "transaction") {
            return (fn: (...args: unknown[]) => unknown) => {
              const tx = target.transaction(fn);
              const wrapped = ((...args: unknown[]) => tx(...args)) as typeof tx;
              wrapped.immediate = ((...args: unknown[]) => {
                immediateTx++;
                return tx.immediate(...args);
              }) as typeof tx.immediate;
              wrapped.deferred = ((...args: unknown[]) =>
                tx.deferred(...args)) as typeof tx.deferred;
              wrapped.exclusive = ((...args: unknown[]) =>
                tx.exclusive(...args)) as typeof tx.exclusive;
              return wrapped;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const gate = createWriterGate(db, root);
      const hold = await gate.acquire("shared", "turn");
      try {
        await hold.retainFolders!(["notes"]);
        immediateTx = 0;
        await hold.assertPeerFolderPlans!(["notes"]);
        expect(immediateTx, "CHECK_PEER_FOLDER_PLANS_READ_FAST_PATH_SKIPS_IMMEDIATE_TX").toBe(0);
      } finally {
        await hold.release();
        raw.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("nested readSnapshot skips redundant inner total_changes() queries", () => {
    const raw = createUiDb(":memory:");
    try {
      let totalChangesQueries = 0;
      const db = new Proxy(raw, {
        get(target, prop) {
          if (prop === "query") {
            return (sql: string) => {
              if (sql.includes("total_changes()")) totalChangesQueries++;
              return target.query(sql);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      readSnapshot(db, () => {
        readSnapshot(db, () => {
          readSnapshot(db, () => 42);
        });
      });
      // Outer readSnapshot runs before + after = 2; inner nested calls must add 0.
      expect(totalChangesQueries, "NESTED_READ_SNAPSHOT_SKIPS_INNER_TOTAL_CHANGES").toBe(2);
    } finally {
      raw.close();
    }
  });
});

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import { createUiDb } from "../src/db/client.js";
import { readSnapshot } from "../src/db/write-worker.js";
import { REFERENCE_BLOB_PROGRAM, parseReferenceBlob } from "../src/brain/reference-blob.js";
import { createReferenceTransport } from "../src/brain/reference-transport.js";
import { readVerified } from "../src/attachments/files.js";
import { resolveAttachmentRefs } from "../src/attachments/resolve.js";
import { createWriterGate } from "../src/brain/writer-gate.js";
import { resolveTurnTarget } from "../src/ws/routing.js";

describe("turn runtime overhead optimizations (#6206)", () => {
  test("REFERENCE_BLOB_PROGRAM spawns at most 2 git subprocesses and readBlob omits UMASK shell wrapper", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-refblob6206-"));
    try {
      const repo = join(root, "repo");
      mkdirSync(repo, { recursive: true });
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: repo,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Odysseus",
            GIT_AUTHOR_EMAIL: "odysseus@ithaca.example",
            GIT_COMMITTER_NAME: "Odysseus",
            GIT_COMMITTER_EMAIL: "odysseus@ithaca.example",
          },
        });
        if (res.exitCode !== 0) throw new Error(res.stderr.toString());
        return res.stdout.toString().trim();
      };
      git(["init", "-q"]);
      writeFileSync(join(repo, "log.md"), "Day 1: Left Troy with twelve ships.\n");
      git(["add", "log.md"]);
      git(["commit", "-q", "-m", "initial"]);
      const commit = git(["rev-parse", "HEAD"]);
      const tree = git(["rev-parse", "HEAD^{tree}"]);

      // Wrap git to count spawns invoked by REFERENCE_BLOB_PROGRAM.
      const countFile = join(root, "git-count");
      const wrapper = join(root, "git-wrap");
      const realGit = Bun.which("git") ?? "/usr/bin/git";
      writeFileSync(
        wrapper,
        `#!/bin/sh\necho x >> '${countFile}'\nexec '${realGit}' "$@"\n`,
        { mode: 0o755 },
      );

      const py = Bun.spawnSync(
        ["python3", "-c", REFERENCE_BLOB_PROGRAM, wrapper, repo, commit, tree, "log.md", "0", "1024"],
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
      let seenCommand: string[] | undefined;
      const transport = createReferenceTransport({
        brainPath: root,
        run: async (cmd) => {
          seenCommand = cmd.command;
          return { exitCode: 0, stdout: py.stdout.toString(), stderr: "", timedOut: false };
        },
      });
      await transport.readBlob({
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

  test("attachments/files exports streaming verifyAttachmentFile and readVerified returns zero-copy Uint8Array", async () => {
    const filesMod = await import("../src/attachments/files.js");
    expect(
      typeof (filesMod as { verifyAttachmentFile?: unknown }).verifyAttachmentFile,
      "FILES_EXPORTS_STREAMING_VERIFY_ATTACHMENT_FILE",
    ).toBe("function");

    const root = mkdtempSync(join(tmpdir(), "odysseus-att6206-"));
    try {
      const fileId = "11111111-1111-4111-8111-111111111111";
      const dir = join(root, ATTACHMENT_DIR, fileId);
      mkdirSync(dir, { recursive: true });
      const data = Buffer.from("Odysseus chart of the Aegean sea.\n");
      const sha256 = createHash("sha256").update(data).digest("hex");
      writeFileSync(join(dir, "chart.txt"), data);
      const row = {
        file_id: fileId,
        stored_name: "chart.txt",
        incoming_name: "chart.txt",
        bytes: data.length,
        sha256,
        media_type: "text/plain",
        kind: "text" as const,
        reader: "direct" as const,
        state: "stored" as const,
        draft_id: "draft-1",
        created_at: 1000,
        track_rejected: 0,
        track_json: null,
      };
      const verified = await readVerified(root, row);
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(Buffer.from(verified.bytes).toString("utf8")).toBe(data.toString("utf8"));
      }
      const resolved = await resolveAttachmentRefs(
        root,
        {
          attachments: () => new Map([[fileId, row]]),
          attachmentRef: () => true,
        },
        [{ fileId }],
        { draftId: "draft-1" },
      );
      expect(resolved).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("brain/application.ts does not dynamically import @schlessera/brain/internal inside BRAIN_LOCK_KEY", () => {
    const src = readFileSync(join(import.meta.dir, "../src/brain/application.ts"), "utf8");
    const lockStart = src.indexOf("options.policy.lock.withLock(");
    expect(lockStart).toBeGreaterThan(0);
    const afterLock = src.slice(lockStart, lockStart + 600);
    expect(afterLock, "BRAIN_APPLICATION_DOES_NOT_IMPORT_CORE_INSIDE_LOCK").not.toContain(
      'import("@schlessera/brain/internal")',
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
              wrapped.deferred = ((...args: unknown[]) => tx.deferred(...args)) as typeof tx.deferred;
              wrapped.exclusive = ((...args: unknown[]) => tx.exclusive(...args)) as typeof tx.exclusive;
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
        await hold.retainFolders(["notes"]);
        immediateTx = 0;
        await hold.assertPeerFolderPlans(["notes"]);
        expect(immediateTx, "CHECK_PEER_FOLDER_PLANS_READ_FAST_PATH_SKIPS_IMMEDIATE_TX").toBe(0);
      } finally {
        await hold.release();
        raw.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("nested readSnapshot skips redundant inner total_changes() queries and resolveTurnTarget skips listProfiles when no stored provider pin", async () => {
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

      let listProfilesCalls = 0;
      const fakeBackend = {
        id: "claude",
        listProfiles: async () => {
          listProfilesCalls++;
          return [];
        },
      };
      const target = await resolveTurnTarget(
        { getBackendForSession: async () => fakeBackend } as never,
        {
          getStoredBackendId: () => "claude",
          getStoredProviderId: () => null,
        } as never,
        "ithaca-session",
        undefined,
      );
      expect(target.backend).toBe(fakeBackend);
      expect(listProfilesCalls, "ROUTING_RESUMED_NO_PIN_SKIPS_LIST_PROFILES").toBe(0);
    } finally {
      raw.close();
    }
  });
});

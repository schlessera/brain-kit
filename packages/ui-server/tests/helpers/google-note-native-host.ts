/**
 * A chat that read a Gmail thread, on a host with the real safety collector,
 * admission view and Google note guard, and Claude's permission wiring over
 * them (#6028). Shared by `google-note-rule-native-claude.test.ts`, which calls
 * the wiring's hooks itself, and the probe that runs the installed Claude
 * runtime over it inside `captureOffline` (#6119); the test never imports that
 * probe, which would start the runtime outside its isolation. Odysseus fixtures only.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPermissionWiring } from "../../../ui-backend-claude/src/permission-hooks";
import { createUiDb } from "../../src/db/client";
import { openSqliteWriter } from "../../src/db/write-worker";
import { createGovernanceWrites } from "../../src/governance/event-writes";
import { createSafetyCollector } from "../../src/governance/safety-collector";
import { createEffectiveSafety } from "../../src/governance/effective-safety";
import { safetyCatalogCreated } from "../../src/governance/safety-store";
import { createGoogleNoteGuard } from "../../src/google/note-guard";
import { idPrint } from "../../src/google/note-rule";
import { holdSafetyRecovery } from "./hold-safety-recovery";

export const THREAD = "19a0c3d2e4f50601";
export const ID_REFUSAL = "This write carries a Gmail id from this chat outside a source line.";
export const VOYAGE = `# Voyage\n\nShip provisioned.\n\nSource: Gmail, Penelope, 2026-07-12, "Voyage", thread ${THREAD}\n`;

/** What the test reads back: the runtime's version and key source, each call's tool result, and the files the calls aimed at. */
export interface NoteNativeOutcome {
  version: string | undefined;
  apiKeySource: string | undefined;
  requests: number;
  calls: number;
  answers: Record<string, string | null>;
  /** Each file's content, or null when it does not exist, by its name in `files` below. */
  files: Record<string, string | null>;
}

/** A chat that read the thread, on a host with the real collector, admission view and note guard, and Claude's wiring over them. */
export async function host(options: { rewrite?: (command: string) => Promise<string> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-note-native-"))),
    brain = join(root, "brain"),
    scratch = join(root, "scratch"),
    home = join(root, "home"),
    // A place in the worker's own /tmp, named as the worker names it whatever the host's TMPDIR (#6062).
    own = mkdtempSync("/tmp/odysseus-scratch-");
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(scratch);
  mkdirSync(home);
  writeFileSync(join(brain, "notes/voyage.md"), VOYAGE);
  // A scratch link into the brain's notes: a write through it lands in the brain.
  symlinkSync(join(brain, "notes"), join(scratch, "notes-link"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer),
    controller = new AbortController();
  holdSafetyRecovery(db);
  const bindingId = crypto.randomUUID();
  const close = async () => {
    controller.abort();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(own, { recursive: true, force: true });
  };
  try {
    await writes.safetyBegin({
      turnId: "voyage",
      bindingId,
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: 0,
    });
    db.exec(
      "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',0,0);INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca','odysseus',0)",
    );
    safetyCatalogCreated(db, "ithaca", "odysseus", "voyage");
    await writes.bind("voyage", "ithaca");
    const collector = createSafetyCollector(db, writes, {
      turnId: "voyage",
      bindingId,
      backendId: "claude",
      sessionId: () => "ithaca",
      brainPath: brain,
      shellProxied: () => false,
      signal: controller.signal,
    });
    await collector.ready("claude", 1);
    const safety = createEffectiveSafety(db, {
      turnId: "voyage",
      sessionId: () => "ithaca",
      policyHash: null,
      writes,
      authority: () => ({ current: true, epoch: "0" }),
    });
    // This chat read the thread: its record holds the thread's id.
    const guard = createGoogleNoteGuard({
      principal: (id) => (id === "odysseus" ? "owner" : "not_owner"),
      store: {
        state: () => ({ marked: true, covered: true, content: true, gaps: [] }),
        load: () => ({ ids: new Set([idPrint(THREAD)]), bodies: [], malformed: false }),
        markGap: async () => {},
      },
    });
    const turn = {
      principalId: "odysseus",
      sessionId: () => "ithaca",
      posture: "interactive" as const,
      isCurrent: () => !controller.signal.aborted,
      connectedPrincipals: () => ["odysseus"],
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Note the voyage plan.",
        signal: controller.signal,
        // A governed typed turn, where the native writers write the brain directly.
        workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
        bridge: {
          emit() {},
          admissionSafety: safety,
          inputSafety: collector,
          requestPermission: async () => ({ behavior: "allow" }),
          googleNoteRule: (write: { toolUseId: string; toolName: string; input: unknown }) =>
            guard.check(turn, write),
        },
      },
      allowedTools: ["Read", "Write", "Edit", "Bash"],
      confirmPatterns: [],
      brainPath: brain,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} },
      childEnv: { PATH: "/usr/bin:/bin" },
      log() {},
      // This runtime runs without the launcher's private mounts: its scratch directory is the host's.
      sharedDirectories: [scratch],
      // As a live worker whose launch mounted nothing of the host's below /tmp (#6064).
      workerTmpMounts: () => [],
      ...(options.rewrite ? { rewriteRtk: options.rewrite } : {}),
    } as never);
    return { root, brain, scratch, own, home, controller, wiring, close };
  } catch (error) {
    await close();
    throw error;
  }
}

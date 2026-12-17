/**
 * #5689: a follow-up turn that starts with an Edit of a file the previous turn
 * Read and then changed with a Bash `sed -i`, through the real safety writer,
 * collector, effective and causal admission views, and Claude's permission
 * wiring, with the chat's native file observations kept across its turns as
 * the Claude turn runner keeps them (`fileVersionsBySession`,
 * `packages/ui-backend-claude/src/turn-runner.ts`).
 *
 * The Edit is refused, correctly, by the native file-version guard alone: the
 * file changed after the agent's last Read. No hook answers with a safety
 * admission text, so the runtime keeps the native reason whichever deny it
 * keeps. After a fresh Read the Edit is admitted.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { NativeFileVersions } from "@schlessera/brain-host-runtime/internal";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SAFETY_ADMISSION_REFUSALS,
  safetyAdmissionRefusalCause,
  toolAdmissionSafety,
  type AdmissionSafetySnapshot,
  type BackendActivityEvent,
  type BackendBridge,
} from "@schlessera/brain-ui-sdk/server";

import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks";
import { holdSiblingEvidence } from "./helpers/pending-sibling-evidence";
import { safetyQueue } from "../src/governance/safety-queue";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { openSqliteWriter } from "../src/db/write-worker";
import { createGovernanceWrites } from "../src/governance/event-writes";
import { createEffectiveSafety } from "../src/governance/effective-safety";
import { createSafetyCollector } from "../src/governance/safety-collector";
import { safetyCatalogCreated } from "../src/governance/safety-store";

type Hooks = NonNullable<ReturnType<typeof createPermissionWiring>["hooks"]>;

const LETTER = "The suitors feast in the hall.\n";
/** `STALE_NATIVE_WRITE`, `packages/host-runtime/src/server/native-file-versions.ts`. */
const STALE_NATIVE_WRITE =
  "File changed since you read it; read it again before writing. Nothing was written.";

async function host() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-follow-up-edit-"));
  mkdirSync(join(root, "notes"), { recursive: true });
  const note = join(root, "notes", "ithaca.md");
  writeFileSync(note, LETTER);
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db),
    writes = createGovernanceWrites(db, writer);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const controller = new AbortController();
  // One chat's native file observations, kept across its turns.
  const fileVersions = new NativeFileVersions();

  /** One turn of the chat, wired as the ws host wires a governed Claude turn. */
  async function turn(
    turnId: string,
    at: number,
    changes: {
      epoch?: () => string;
      policyHash?: () => string | null;
      onLock?: () => void;
    } = {},
  ) {
    const bindingId = crypto.randomUUID();
    const first = at === 0;
    await writes.safetyBegin({
      turnId,
      bindingId,
      // The chat's first turn learns its session id after it begins.
      sessionId: first ? null : "ithaca",
      principalId: principal.id,
      backendId: "claude",
      at,
    });
    if (first) {
      db.query(
        "INSERT INTO sessions(id,created_at,last_active_at,backend_id) VALUES('ithaca',0,0,'claude')",
      ).run();
      db.query(
        "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('ithaca',?,0)",
      ).run(principal.id);
      safetyCatalogCreated(db, "ithaca", principal.id, turnId);
      await writes.bind(turnId, "ithaca");
    }
    const collector = createSafetyCollector(db, writes, {
      turnId,
      bindingId,
      sessionId: () => "ithaca",
      backendId: "claude",
      signal: controller.signal,
      shellProxied: () => true,
      brainPath: root,
    });
    await collector.ready("claude", 1);
    const effective = createEffectiveSafety(db, {
      turnId,
      sessionId: () => "ithaca",
      policyHash: null,
      writes,
      authority: () => ({ current: true, epoch: changes.epoch?.() ?? "0" }),
    });
    // The host's policy is fixed per view; a policy change reaches a call as a different hash.
    const safety: typeof effective = changes.policyHash
      ? { ...effective, read: () => ({ ...effective.read(), policyHash: changes.policyHash!() }) }
      : effective;
    const activity: BackendActivityEvent[] = [];
    const bridge: BackendBridge = {
      emit() {},
      admissionSafety: safety,
      activity: (event) => {
        activity.push(event);
      },
      requestPermission: async () => ({ behavior: "allow" }),
      inputSafety: collector,
    };
    const wiring = createPermissionWiring({
      req: {
        prompt: "Tidy the note about the hall",
        bridge,
        signal: controller.signal,
        workerSandbox: {
          brain: root,
          profile: "governed",
          commandPolicy: { hash: null, deny: [], confirm: [], outwardAllow: [] },
        } as never,
      },
      allowedTools: ["Read", "Edit", "Bash"],
      confirmPatterns: [],
      brainPath: root,
      fileVersions,
      turnLock: {
        acquireForTool: async () => {
          changes.onLock?.();
          return { ok: true };
        },
        releaseForTool() {},
      } as never,
      childEnv: {},
      log() {},
    });
    const hooks = wiring.hooks!;
    /** The view a call's admission reads, for the snapshot receipt. */
    const view = (id: string, tool: string): AdmissionSafetySnapshot =>
      collector.forAdmission!(id, tool, safety).read();
    return { turnId, bindingId, collector, safety, hooks, activity, view };
  }

  return {
    root,
    note,
    db,
    writer,
    writes,
    turn,
    async close() {
      controller.abort();
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const matches = (matcher: string | undefined, tool: string) =>
  matcher === undefined || new RegExp(matcher).test(tool);

/** Every PreToolUse hook the runtime runs for the call, in parallel; the deny reasons. */
async function pre(hooks: Hooks, tool: string, input: Record<string, unknown>, id: string) {
  const outputs = await Promise.all(
    hooks
      .PreToolUse!.filter((group) => matches(group.matcher, tool))
      .flatMap((group) => group.hooks)
      .map((hook) =>
        hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: tool,
            tool_input: input,
            tool_use_id: id,
          } as never,
          id,
          { signal: new AbortController().signal },
        ),
      ),
  );
  return outputs
    .map(
      (output) =>
        (
          output as {
            hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
          }
        ).hookSpecificOutput,
    )
    .filter((answer) => answer?.permissionDecision === "deny")
    .map((answer) => answer!.permissionDecisionReason);
}

/** Every PostToolUse hook the runtime runs once the call returned. */
async function post(
  hooks: Hooks,
  tool: string,
  input: Record<string, unknown>,
  id: string,
  response: unknown,
) {
  await Promise.all(
    (hooks.PostToolUse ?? [])
      .filter((group) => matches(group.matcher, tool))
      .flatMap((group) => group.hooks)
      .map((hook) =>
        hook(
          {
            hook_event_name: "PostToolUse",
            tool_name: tool,
            tool_input: input,
            tool_use_id: id,
            tool_response: response,
          } as never,
          id,
          { signal: new AbortController().signal },
        ),
      ),
  );
}

/**
 * Turn 1 Reads the note and changes it with a Bash `sed -i`, every call
 * admitted and its result recorded, and ends; turn 2 of the chat begins.
 */
async function followUp(
  h: Awaited<ReturnType<typeof host>>,
  changes?: Parameters<Awaited<ReturnType<typeof host>>["turn"]>[2],
) {
  const one = await h.turn("hall-1", 0);
  const read = { file_path: h.note };
  expect(await pre(one.hooks, "Read", read, "read-1"), "TURN1_READ_ADMITTED").toEqual([]);
  await post(one.hooks, "Read", read, "read-1", {
    type: "text",
    file: { filePath: h.note, content: LETTER, numLines: 1, startLine: 1, totalLines: 1 },
  });
  const sed = { command: "sed -i 's/suitors/guests/' notes/ithaca.md" };
  expect(await pre(one.hooks, "Bash", sed, "sed-1"), "TURN1_SED_ADMITTED").toEqual([]);
  const ran = Bun.spawnSync(["sed", "-i", "s/suitors/guests/", "notes/ithaca.md"], { cwd: h.root });
  expect(ran.exitCode, "TURN1_SED_RAN").toBe(0);
  expect(readFileSync(h.note, "utf8"), "TURN1_SED_CHANGED_THE_NOTE").toBe(
    "The guests feast in the hall.\n",
  );
  await post(one.hooks, "Bash", sed, "sed-1", {
    stdout: "",
    stderr: "",
    interrupted: false,
    isImage: false,
  });
  await h.writes.safetyEnd("hall-1");
  return h.turn("hall-2", 1, changes);
}

const EDIT = (note: string) => ({ file_path: note, old_string: "guests", new_string: "friends" });

/** A fresh Read of the note in turn 2, as the native guard asks. */
async function reread(h: Awaited<ReturnType<typeof host>>, two: { hooks: Hooks }, id: string) {
  const read = { file_path: h.note };
  expect(await pre(two.hooks, "Read", read, id), "TURN2_READ_ADMITTED").toEqual([]);
  const content = readFileSync(h.note, "utf8");
  await post(two.hooks, "Read", read, id, {
    type: "text",
    file: { filePath: h.note, content, numLines: 1, startLine: 1, totalLines: 1 },
  });
}

/** The fields every stale-admission check reads. */
const fields = (snapshot: AdmissionSafetySnapshot) => ({
  recordingAvailable: snapshot.recordingAvailable,
  recordingPending: snapshot.recordingPending,
  operationRecordingAvailable: snapshot.operationRecordingAvailable,
  callAdmissionValid: snapshot.callAdmissionValid,
  authorityCurrent: snapshot.authorityCurrent,
  restricted: snapshot.restricted,
});

test("a follow-up turn's first Edit after sed -i is refused only by the native guard, and admitted after a fresh Read (#5689)", async () => {
  const h = await host();
  try {
    const two = await followUp(h);
    // The receipt: what the Edit's admission reads, taken before it runs.
    const root = fields(two.safety.read()),
      view = fields(two.view("edit-2", "Edit"));
    const reasons = await pre(two.hooks, "Edit", EDIT(h.note), "edit-2");
    // Every deny is the native guard's: none is a safety admission text, so the
    // reason the runtime keeps names the real cause.
    expect(reasons.length, "TURN2_EDIT_REFUSED").toBeGreaterThan(0);
    expect(new Set(reasons), "TURN2_EDIT_REFUSED_ONLY_AS_STALE_NATIVE").toEqual(
      new Set([STALE_NATIVE_WRITE]),
    );
    expect(reasons.filter((reason) => safetyAdmissionRefusalCause(reason) !== null)).toEqual([]);
    expect(root, "TURN2_ROOT_VIEW_HEALTHY").toEqual({
      recordingAvailable: true,
      recordingPending: false,
      operationRecordingAvailable: true,
      callAdmissionValid: undefined,
      authorityCurrent: true,
      restricted: false,
    });
    expect(view, "TURN2_EDIT_VIEW_HEALTHY").toEqual({
      recordingAvailable: true,
      recordingPending: false,
      operationRecordingAvailable: true,
      callAdmissionValid: true,
      authorityCurrent: true,
      restricted: false,
    });
    expect(two.activity.filter((event) => event.kind === "permission_denied")).toEqual([]);
    // After a fresh Read, the same Edit as a new call is admitted.
    await reread(h, two, "read-2");
    expect(await pre(two.hooks, "Edit", EDIT(h.note), "edit-3"), "TURN2_EDIT_ADMITTED").toEqual([]);
  } finally {
    await h.close();
  }
});

test("the follow-up Edit still refuses on recording loss, an authority epoch change or a policy change (#5689)", async () => {
  // Recording loss: this turn's recorder failed before the Edit.
  const lost = await host();
  try {
    const two = await followUp(lost);
    await reread(lost, two, "read-lost");
    await lost.writes.safetyFail("hall-2", new Error("Simulated recorder loss"));
    expect(await pre(two.hooks, "Edit", EDIT(lost.note), "edit-lost"), "LOSS_REFUSES").toContain(
      SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    );
  } finally {
    await lost.close();
  }
  // Authority epoch change while the Edit is being admitted.
  let epoch = "0";
  const moved = await host();
  try {
    const two = await followUp(moved, { epoch: () => epoch, onLock: () => (epoch = "1") });
    await reread(moved, two, "read-epoch");
    expect(await pre(two.hooks, "Edit", EDIT(moved.note), "edit-epoch"), "EPOCH_REFUSES").toContain(
      SAFETY_ADMISSION_REFUSALS.authority_changed,
    );
  } finally {
    await moved.close();
  }
  // Policy change while the Edit is being admitted.
  let policy: string | null = null;
  const changed = await host();
  try {
    const two = await followUp(changed, {
      policyHash: () => policy,
      onLock: () => (policy = "b".repeat(64)),
    });
    await reread(changed, two, "read-policy");
    expect(
      await pre(two.hooks, "Edit", EDIT(changed.note), "edit-policy"),
      "POLICY_REFUSES",
    ).toContain(SAFETY_ADMISSION_REFUSALS.authority_changed);
  } finally {
    await changed.close();
  }
});

test("a call id reused under another tool name refuses as call_invalid on the real collector (#5711)", async () => {
  const h = await host();
  try {
    const two = await followUp(h);
    two.view("reused", "Edit");
    let refusal: unknown;
    try {
      toolAdmissionSafety(
        { admissionSafety: two.safety, inputSafety: two.collector } as never,
        "reused",
        "Bash",
      );
    } catch (error) {
      refusal = error;
    }
    expect((refusal as Error | undefined)?.message, "REUSED_ID_IS_CALL_INVALID").toBe(
      SAFETY_ADMISSION_REFUSALS.call_invalid,
    );
  } finally {
    await h.close();
  }
});

test("a view that becomes unreadable while a sibling's evidence settles refuses with the fixed text (#5711)", async () => {
  const h = await host();
  try {
    const two = await followUp(h);
    const view = two.collector.forAdmission!("settling", "Bash", two.safety);
    const before = view.read();
    const release = await holdSiblingEvidence(
      h.writer,
      h.writes,
      "hall-2",
      two.bindingId,
      "ithaca",
    );
    let failure: unknown, revision: string | undefined;
    try {
      let released = false;
      for (const pending of view.pendingRecording!(before, undefined)) {
        if (!released) {
          released = true;
          await release();
          // The safety history's revision moves backwards, so the settlement read throws.
          revision = (h.db.query("SELECT revision FROM safety_meta").get() as { revision: string })
            .revision;
          h.db.exec("UPDATE safety_meta SET revision='0'");
        }
        await pending;
      }
    } catch (error) {
      failure = error;
    } finally {
      // A one-off failure: the history reads again afterwards.
      if (revision !== undefined) h.db.query("UPDATE safety_meta SET revision=?").run(revision);
    }
    // The waiting call is refused, with the fixed text, even though the next read would succeed.
    expect((failure as Error | undefined)?.message, "SETTLEMENT_FAILURE_REFUSES").toBe(
      SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    );
  } finally {
    await h.close();
  }
});

test("a causal view whose root wait rejects or throws refuses with the fixed text (#5711)", async () => {
  const h = await host();
  try {
    const two = await followUp(h);
    for (const failing of ["rejects", "throws", "calls", "factory"] as const) {
      const root = {
        ...two.safety,
        pendingRecording:
          failing === "factory"
            ? (): Iterable<Promise<void>> => ({
                [Symbol.iterator]() {
                  throw new Error("Safety queue unreadable");
                },
              })
            : failing === "calls"
              ? (): Iterable<Promise<void>> => {
                  throw new Error("Safety queue unreadable");
                }
              : function* () {
                  if (failing === "throws") throw new Error("Safety queue unreadable");
                  yield Promise.reject(new Error("Safety queue unreadable"));
                },
      };
      const view = two.collector.forAdmission!(`wait-${failing}`, "Bash", root);
      let failure: unknown;
      try {
        for (const pending of view.pendingRecording!(view.read(), undefined)) await pending;
      } catch (error) {
        failure = error;
      }
      expect(
        (failure as Error | undefined)?.message,
        `WAIT_${failing.toUpperCase()}_FIXED_TEXT`,
      ).toBe(SAFETY_ADMISSION_REFUSALS.recording_unavailable);
    }
  } finally {
    await h.close();
  }
});

test("a queue notification whose sample fails leaves the wait's outcome unchanged (#5711)", async () => {
  const h = await host();
  try {
    const two = await followUp(h);
    const view = two.collector.forAdmission!("notified", "Bash", two.safety);
    const before = view.read();
    const release = await holdSiblingEvidence(
      h.writer,
      h.writes,
      "hall-2",
      two.bindingId,
      "ithaca",
    );
    const queue = safetyQueue(h.db);
    const baseline = queue.listeners.size;
    let failure: unknown;
    try {
      let notified = false;
      for (const pending of view.pendingRecording!(before, undefined)) {
        if (!notified) {
          notified = true;
          // One notification whose sample cannot read the queue.
          const iterate = queue.pending[Symbol.iterator];
          queue.pending[Symbol.iterator] = () => {
            throw new Error("Safety queue unreadable");
          };
          try {
            for (const listener of [...queue.listeners]) listener();
          } finally {
            queue.pending[Symbol.iterator] = iterate;
          }
          await release();
        }
        await pending;
      }
    } catch (error) {
      failure = error;
    }
    expect((failure as Error | undefined)?.message, "NOTIFIED_SAMPLE_FAILURE_REFUSES_NOTHING").toBe(
      undefined,
    );
    expect(queue.listeners.size, "WAIT_LISTENERS_REMOVED").toBe(baseline);
  } finally {
    await h.close();
  }
});

test("a consumer that stops waiting closes the root's wait and its listeners (#5711)", async () => {
  const h = await host();
  try {
    const two = await followUp(h);
    const view = two.collector.forAdmission!("stopped", "Bash", two.safety);
    const before = view.read();
    const release = await holdSiblingEvidence(
      h.writer,
      h.writes,
      "hall-2",
      two.bindingId,
      "ithaca",
    );
    const queue = safetyQueue(h.db);
    const baseline = queue.listeners.size;
    let subscribed = 0;
    for (const _pending of view.pendingRecording!(before, undefined)) {
      subscribed = queue.listeners.size;
      break;
    }
    const after = queue.listeners.size;
    await release();
    expect(subscribed, "WAIT_SUBSCRIBED").toBeGreaterThan(baseline);
    expect(after, "STOPPED_WAIT_UNSUBSCRIBED").toBe(baseline);
  } finally {
    await h.close();
  }
});

/**
 * Each cause of a safety admission refusal has its own fixed message at
 * Claude's PreToolUse fence (#5711), and the backend reports the refusal on
 * the activity side channel so the host's refusal record carries its cause.
 */
import { describe, expect, test } from "bun:test";
import {
  SAFETY_ADMISSION_REFUSALS,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
  type BackendActivityEvent,
  type SafetyAdmissionCause,
} from "@schlessera/brain-ui-sdk/server";

import { createPermissionWiring } from "../src/permission-hooks.js";

const HEALTHY: AdmissionSafetySnapshot = {
  evidenceRevision: "1",
  trustRevision: "1",
  authorityEpoch: "1",
  scope: "ithaca",
  policyHash: null,
  restricted: false,
  recordingAvailable: true,
  recordingPending: false,
  operationRecordingAvailable: true,
  authorityCurrent: true,
};

/** The host state behind each cause, as the admission view reports it. */
const STATES: Record<Exclude<SafetyAdmissionCause, "evidence_changed">, AdmissionSafetySnapshot> = {
  // Independent evidence still pending when the bounded wait ends.
  recording_pending: {
    ...HEALTHY,
    recordingAvailable: false,
    recordingPending: true,
  },
  // This turn's recorder failed.
  recording_unavailable: {
    ...HEALTHY,
    recordingAvailable: false,
    operationRecordingAvailable: false,
  },
  // The turn's authority ended.
  authority_changed: { ...HEALTHY, authorityCurrent: false },
  // This call's own admission state is invalid while recording is otherwise healthy.
  call_invalid: {
    ...HEALTHY,
    recordingAvailable: false,
    callAdmissionValid: false,
  },
};

function wiring(read: () => AdmissionSafetySnapshot) {
  const live = new AbortController();
  const activity: BackendActivityEvent[] = [];
  const refused: string[] = [];
  const admissionSafety: AdmissionSafety = {
    read,
    *pendingRecording() {},
    subscribe: () => () => {},
  };
  const { hooks } = createPermissionWiring({
    req: {
      prompt: "Count the suitors in the hall",
      signal: live.signal,
      bridge: {
        emit: () => {},
        activity: (event: BackendActivityEvent) => {
          activity.push(event);
        },
        requestPermission: async () => ({ behavior: "allow" }),
        admissionSafety,
        inputSafety: {
          ready: async () => {},
          begin: async () => {},
          result: async () => {},
          refused: async (id: string) => {
            refused.push(id);
          },
          allowed: async () => {},
        },
      },
    } as never,
    allowedTools: ["Read", "Edit"],
    confirmPatterns: [],
    brainPath: "/srv/odysseus-brain",
    turnLock: {
      acquireForTool: async () => ({ ok: true }),
      releaseForTool() {},
    } as never,
    childEnv: {},
    log: () => {},
  });
  const run = async (tool_name: string, tool_input: Record<string, unknown>, id: string) => {
    const matching = hooks!
      .PreToolUse!.filter((group) => !group.matcher || new RegExp(group.matcher).test(tool_name))
      .map((group) => group.hooks[0]!);
    const outputs = await Promise.all(
      matching.map((hook) =>
        hook(
          {
            hook_event_name: "PreToolUse",
            tool_name,
            tool_input,
            tool_use_id: id,
          } as never,
          id,
          { signal: live.signal },
        ),
      ),
    );
    return outputs
      .map(
        (output) =>
          (
            output as {
              hookSpecificOutput?: {
                permissionDecision?: string;
                permissionDecisionReason?: string;
              };
            }
          ).hookSpecificOutput,
      )
      .filter((answer) => answer?.permissionDecision === "deny")
      .map((answer) => answer!.permissionDecisionReason);
  };
  return { run, activity, refused, hooks: hooks! };
}
const wiringWithHooks = (read: () => AdmissionSafetySnapshot) => wiring(read);

const EDIT = {
  file_path: "/srv/odysseus-brain/notes/ithaca.md",
  old_string: "suitors",
  new_string: "guests",
};

describe("Claude PreToolUse safety refusals name their cause (#5711)", () => {
  for (const [cause, state] of Object.entries(STATES) as [
    keyof typeof STATES,
    AdmissionSafetySnapshot,
  ][]) {
    test(`${cause} refuses with its own message and reports it`, async () => {
      const { run, activity, refused } = wiring(() => state);
      const reasons = await run("Edit", EDIT, `oar-${cause}`);
      expect(reasons.length, `CLAUDE_${cause}_DENIES`).toBeGreaterThan(0);
      expect(new Set(reasons), `CLAUDE_${cause}_MESSAGE`).toEqual(
        new Set([SAFETY_ADMISSION_REFUSALS[cause]]),
      );
      expect(refused, `CLAUDE_${cause}_REFUSED_AT_COLLECTOR`).toContain(`oar-${cause}`);
      expect(activity, `CLAUDE_${cause}_REPORTED_ONCE`).toEqual([
        {
          kind: "permission_denied",
          toolUseId: `oar-${cause}`,
          requestKind: "tool",
          reason: SAFETY_ADMISSION_REFUSALS[cause],
        },
      ]);
    });
  }

  test("an admission whose hooks the runtime abandons is reported once (#5711)", async () => {
    const { hooks, activity } = wiringWithHooks(() => STATES.recording_unavailable);
    const matching = hooks
      .PreToolUse!.filter((group) => !group.matcher || new RegExp(group.matcher).test("Edit"))
      .map((group) => group.hooks[0]!);
    const signals = matching.map(() => new AbortController());
    const runs = matching.map((hook, index) =>
      hook(
        {
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: EDIT,
          tool_use_id: "oar-abandoned",
        } as never,
        "oar-abandoned",
        { signal: signals[index]!.signal },
      ),
    );
    // The runtime abandons every hook before any returns.
    for (const signal of signals) signal.abort();
    await Promise.all(runs);
    expect(activity, "ABANDONED_ADMISSION_REPORTED_ONCE").toHaveLength(1);
  });

  test("an unreadable safety state refuses as recording unavailable", async () => {
    const { run } = wiring(() => {
      throw new Error("Invalid live safety revision");
    });
    const reasons = await run("Edit", EDIT, "oar-unreadable");
    expect(new Set(reasons), "CLAUDE_UNREADABLE_MESSAGE").toEqual(
      new Set([SAFETY_ADMISSION_REFUSALS.recording_unavailable]),
    );
  });

  test("every message is distinct, fixed and says that nothing ran", () => {
    const messages = Object.values(SAFETY_ADMISSION_REFUSALS);
    expect(new Set(messages).size, "FIVE_DISTINCT_MESSAGES").toBe(5);
    for (const message of messages) expect(message).toContain("Nothing ran");
  });

  test("a healthy admission view refuses nothing and reports nothing", async () => {
    const { run, activity } = wiring(() => HEALTHY);
    expect(
      await run("Read", { file_path: "/srv/odysseus-brain/notes/ithaca.md" }, "oar-ok"),
    ).toEqual([]);
    expect(activity).toEqual([]);
  });
});

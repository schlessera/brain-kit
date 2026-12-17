/**
 * Each cause of a safety admission refusal has its own fixed message at Pi's
 * tool admission (#5711), and the backend reports the refusal on the activity
 * side channel so the host's refusal record carries its cause.
 */
import { describe, expect, test } from "bun:test";
import {
  compileConfirmPatterns,
  DEFAULT_CONFIRM_BASH_PATTERNS,
  SAFETY_ADMISSION_REFUSALS,
  type AdmissionSafetySnapshot,
  type BackendActivityEvent,
  type SafetyAdmissionCause,
} from "@schlessera/brain-ui-sdk/server";

import { createPermissionGate } from "../src/permission-gate";
import { DEFAULT_PI_ALLOWED_TOOLS } from "../src/tools";
import { createTurnContext } from "../src/turn-context";
import { preparePiOutwardPlan, revalidatePiAdmission } from "../src/tool-admission";
import { commitOutwardPlan, prepareOutwardPlan } from "@schlessera/brain-host-runtime/internal";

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

const STATES: Record<Exclude<SafetyAdmissionCause, "evidence_changed">, AdmissionSafetySnapshot> = {
  recording_pending: { ...HEALTHY, recordingAvailable: false, recordingPending: true },
  recording_unavailable: {
    ...HEALTHY,
    recordingAvailable: false,
    operationRecordingAvailable: false,
  },
  authority_changed: { ...HEALTHY, authorityCurrent: false },
  call_invalid: { ...HEALTHY, recordingAvailable: false, callAdmissionValid: false },
};

function gate(read: () => AdmissionSafetySnapshot) {
  const activity: BackendActivityEvent[] = [];
  const refused: string[] = [];
  const turn = createTurnContext();
  turn.bridge = {
    emit: () => {},
    activity: (event: BackendActivityEvent) => {
      // Only refusals: Pi also reports each call's outward classification.
      if (event.kind === "permission_denied") activity.push(event);
    },
    requestPermission: async () => ({ behavior: "allow" }),
    admissionSafety: { read, *pendingRecording() {}, subscribe: () => () => {} },
    inputSafety: {
      ready: async () => {},
      begin: async () => {},
      result: async () => {},
      refused: async (id: string) => {
        refused.push(id);
      },
      allowed: async () => {},
    },
  } as never;
  let handler:
    | ((event: {
        toolName: string;
        toolCallId: string;
        input: unknown;
      }) => Promise<{ block: boolean; reason?: string } | undefined>)
    | undefined;
  const extension = createPermissionGate({
    turn,
    allowedTools: new Set(DEFAULT_PI_ALLOWED_TOOLS),
    confirmPatterns: compileConfirmPatterns(DEFAULT_CONFIRM_BASH_PATTERNS, () => {}),
  });
  (typeof extension === "function" ? extension : extension.factory)({
    on: (event: string, h: unknown) => {
      if (event === "tool_call") handler = h as typeof handler;
    },
  } as never);
  return { handler: handler!, activity, refused, turn };
}

describe("Pi tool admission safety refusals name their cause (#5711)", () => {
  for (const [cause, state] of Object.entries(STATES) as [
    keyof typeof STATES,
    AdmissionSafetySnapshot,
  ][]) {
    test(`${cause} blocks with its own message and reports it`, async () => {
      const { handler, activity, refused } = gate(() => state);
      const answer = await handler({
        toolName: "write_file",
        toolCallId: `oar-${cause}`,
        input: { path: "notes/ithaca.md", content: "The suitors are gone." },
      });
      expect(answer, `PI_${cause}_MESSAGE`).toEqual({
        block: true,
        reason: SAFETY_ADMISSION_REFUSALS[cause],
      });
      expect(refused, `PI_${cause}_REFUSED_AT_COLLECTOR`).toEqual([`oar-${cause}`]);
      expect(activity, `PI_${cause}_REPORTED_ONCE`).toEqual([
        {
          kind: "permission_denied",
          toolUseId: `oar-${cause}`,
          requestKind: "tool",
          reason: SAFETY_ADMISSION_REFUSALS[cause],
        },
      ]);
    });
  }

  test("an unreadable safety state blocks as recording unavailable", async () => {
    const { handler } = gate(() => {
      throw new Error("Invalid live safety revision");
    });
    const answer = await handler({
      toolName: "write_file",
      toolCallId: "oar-unreadable",
      input: { path: "notes/ithaca.md", content: "The suitors are gone." },
    });
    expect(answer, "PI_UNREADABLE_MESSAGE").toEqual({
      block: true,
      reason: SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    });
  });

  test("outward planning turns an unreadable safety state into the fixed text", () => {
    const broken = {
      read: (): AdmissionSafetySnapshot => {
        throw new Error("Invalid live safety revision");
      },
      subscribe: () => () => {},
    };
    const plan = (safety: typeof broken) => () =>
      preparePiOutwardPlan(createTurnContext(), {
        toolName: "bash",
        input: { command: "git push origin main" },
        safety,
      });
    expect(plan(broken), "PI_PLANNING_READ_IS_FIXED_TEXT").toThrow(
      SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    );
    expect(() =>
      prepareOutwardPlan({
        toolName: "Bash",
        shellToolName: "Bash",
        input: { command: "git push origin main" },
        safety: broken,
      }),
    ).toThrow(SAFETY_ADMISSION_REFUSALS.recording_unavailable);
  });

  test("an outward commit names the call's own invalid view before a restricted root's evidence (#5711)", () => {
    const view = (snapshot: AdmissionSafetySnapshot) => ({
      read: () => snapshot,
      subscribe: () => () => {},
    });
    const plan = prepareOutwardPlan({
      toolName: "Bash",
      shellToolName: "Bash",
      input: { command: "git push origin main" },
    });
    expect(plan.classification.actions.length, "PLAN_IS_OUTWARD").toBeGreaterThan(0);
    expect(
      commitOutwardPlan(plan, {
        bridge: { admissionSafety: view({ ...HEALTHY, restricted: true }) } as never,
        safety: view({ ...HEALTHY, recordingAvailable: false, callAdmissionValid: false }),
        before: HEALTHY,
        approved: false,
      }),
      "OUTWARD_OWN_STATE_FIRST",
    ).toBe(SAFETY_ADMISSION_REFUSALS.call_invalid);
  });

  test("a call whose own admission record is gone is refused as an invalid call", () => {
    const { turn } = gate(() => HEALTHY);
    expect(
      revalidatePiAdmission(turn, "bash", "oar-unknown", { command: "git push origin main" }),
      "PI_UNADMITTED_CALL_IS_CALL_INVALID",
    ).toBe(SAFETY_ADMISSION_REFUSALS.call_invalid);
  });

  test("a healthy admission view blocks nothing and reports nothing", async () => {
    const { handler, activity } = gate(() => HEALTHY);
    const answer = await handler({
      toolName: "read_file",
      toolCallId: "oar-ok",
      input: { path: "notes/ithaca.md" },
    });
    expect(answer?.block ?? false).toBe(false);
    expect(activity).toEqual([]);
  });
});

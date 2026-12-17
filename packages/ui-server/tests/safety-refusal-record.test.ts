/**
 * The host's refusal record names the cause of a safety admission refusal
 * (#5711): the Activity `approval_decision` and `approval_expired` events
 * carry `safetyCause`, and the roadblock signature attributes it. The relays'
 * `safety_changed` refusal uses the same per-cause message.
 */
import { describe, expect, test } from "bun:test";
import {
  SAFETY_ADMISSION_REFUSALS,
  type AdmissionSafetySnapshot,
  type SafetyAdmissionCause,
} from "@schlessera/brain-ui-sdk/server";

import { createTurnRecorder } from "../src/activity/recorder.js";
import { createActivityStore } from "../src/activity/store.js";
import { createUiDb } from "../src/db/client.js";
import { queryGovernanceEvents, type GovernanceEvent } from "../src/governance/events.js";
import { classifyRoadblocks, type TracedCall } from "../src/governance/roadblocks.js";
import { relayRecordingRefusal } from "../src/ws/session-run/backend-entry.js";
import { createActivity } from "../src/ws/bridge-capabilities/activity.js";

function recorded(turnId: string) {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "test" });
  const recorder = createTurnRecorder({ store, governanceDb: db }, { turnId, sessionId: null });
  return {
    store,
    recorder,
    events: (eventType: string) =>
      (store.snapshotRun(turnId)?.events ?? [])
        .filter((event) => event.eventType === eventType)
        .map((event) => event.payload as Record<string, unknown>),
    roadblocks: () =>
      queryGovernanceEvents(db, { turnId, kinds: ["roadblock"], limit: 50 }).map(
        (event) => event.payload as { signature: string; category: string },
      ),
  };
}

/** A refused Edit, then a successful one: the refusal is the episode's first failure. */
function refuseThenEdit(turn: ReturnType<typeof recorded>, reason: string) {
  const { recorder } = turn;
  const input = { file_path: "notes/ithaca.md", old_string: "suitors", new_string: "guests" };
  recorder.observeFrame({ type: "tool_use_start", toolUseId: "e1", toolName: "Edit" });
  recorder.observeFrame({ type: "tool_use_complete", toolUseId: "e1", toolName: "Edit", input });
  recorder.observeActivity({
    kind: "permission_denied",
    toolUseId: "e1",
    requestKind: "tool",
    reason,
  });
  recorder.observeFrame({ type: "tool_result", toolUseId: "e1", output: reason, isError: true });
  recorder.observeFrame({ type: "tool_use_start", toolUseId: "e2", toolName: "Edit" });
  recorder.observeFrame({ type: "tool_use_complete", toolUseId: "e2", toolName: "Edit", input });
  recorder.observeFrame({ type: "tool_result", toolUseId: "e2", output: "ok", isError: false });
  recorder.finish("success");
}

describe("the host refusal record carries the safety cause (#5711)", () => {
  for (const cause of Object.keys(SAFETY_ADMISSION_REFUSALS) as SafetyAdmissionCause[]) {
    test(`${cause} is recorded on the denial and attributed by the roadblock`, () => {
      const turn = recorded(`turn-${cause}`);
      refuseThenEdit(turn, SAFETY_ADMISSION_REFUSALS[cause]);
      expect(turn.store.getSpan("e1")?.outcome, `${cause}_SPAN_DENIED`).toBe("denied");
      expect(turn.events("approval_decision"), `${cause}_DECISION_CARRIES_CAUSE`).toEqual([
        { decision: "deny", requestKind: "tool", safetyCause: cause },
      ]);
      const [roadblock, ...rest] = turn.roadblocks();
      expect(rest).toEqual([]);
      expect(roadblock?.category).toBe("permission_denied");
      expect(roadblock?.signature, `${cause}_ROADBLOCK_ATTRIBUTES_CAUSE`).toEndWith(
        `|permission_denied safety ${cause}`,
      );
    });
  }

  test("any other denial reason records no cause", () => {
    for (const reason of [
      "This turn has no way to ask anyone for permission.",
      // Text that only quotes a fixed message attributes nothing.
      `Hook said: ${SAFETY_ADMISSION_REFUSALS.authority_changed}`,
    ]) {
      const turn = recorded("turn-other");
      refuseThenEdit(turn, reason);
      expect(turn.events("approval_decision")).toEqual([{ decision: "deny", requestKind: "tool" }]);
      expect(turn.roadblocks()[0]?.signature).toEndWith("|permission_denied denied");
    }
  });

  test("a card withdrawn for a safety cause records it on its expiry", () => {
    const turn = recorded("turn-withdrawn");
    turn.recorder.observeFrame({ type: "tool_use_start", toolUseId: "n1", toolName: "Bash" });
    turn.recorder.onApprovalDecision("n1", "expire", "command", undefined, undefined, {
      cause: "safety_changed",
      reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
      outcome: "cancelled",
    } as never);
    turn.recorder.finish("success");
    expect(turn.events("approval_expired")).toEqual([
      {
        requestKind: "command",
        cause: "safety_changed",
        reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
        safetyCause: "evidence_changed",
      },
    ]);
  });
});

describe("the relays' safety_changed refusal uses the cause message (#5711)", () => {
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
  const current = () => true;

  test("each cause it can see refuses with its own message", () => {
    expect(
      relayRecordingRefusal({ ...HEALTHY, authorityEpoch: "2" }, HEALTHY, current),
      "RELAY_AUTHORITY",
    ).toEqual({
      allowed: false,
      cause: "safety_changed",
      message: SAFETY_ADMISSION_REFUSALS.authority_changed,
    });
    expect(
      relayRecordingRefusal(
        { ...HEALTHY, recordingAvailable: false, recordingPending: true },
        HEALTHY,
        current,
      ),
      "RELAY_PENDING",
    ).toEqual({
      allowed: false,
      cause: "safety_changed",
      message: SAFETY_ADMISSION_REFUSALS.recording_pending,
    });
    expect(
      relayRecordingRefusal({ ...HEALTHY, recordingAvailable: false }, HEALTHY, current),
      "RELAY_SHARED_RECORDER_LOST",
    ).toEqual({
      allowed: false,
      cause: "safety_changed",
      message: SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    });
  });

  test("this turn's own recording loss stays egress_unavailable, and health admits", () => {
    expect(
      relayRecordingRefusal(
        { ...HEALTHY, recordingAvailable: false, operationRecordingAvailable: false },
        HEALTHY,
        current,
      ),
    ).toEqual({
      allowed: false,
      cause: "egress_unavailable",
      message: "Input recording is unavailable; the turn was stopped.",
    });
    expect(relayRecordingRefusal(HEALTHY, HEALTHY, current)).toBeNull();
    expect(relayRecordingRefusal(HEALTHY, HEALTHY, () => false)?.cause).toBe("egress_unavailable");
  });
});

describe("a voice turn's posture outcome (#5711)", () => {
  test("a safety admission refusal is not published as the voice posture's denial", () => {
    const outcomes = new Map<string, unknown>();
    const activity = createActivity(
      {
        host: {
          coordinator: {
            resolvedApprovals: outcomes,
            recordApprovalOutcome: (id: string, record: unknown) => outcomes.set(id, record),
          },
          catalog: undefined,
        },
        turn: { turnId: "voyage", sessionId: "ithaca" },
        turnId: "voyage",
        principalId: "odysseus",
        signal: new AbortController().signal,
        work: { posture: "voice" },
        principalIsAuthorized: () => true,
      } as never,
      {} as never,
      {},
    ).activity!;
    activity({
      kind: "permission_denied",
      toolUseId: "safety",
      requestKind: "tool",
      reason: SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    });
    activity({
      kind: "permission_denied",
      toolUseId: "posture",
      requestKind: "tool",
      reason: "This turn has no way to ask anyone for permission.",
    });
    expect(outcomes.get("safety"), "SAFETY_REFUSAL_IS_NOT_A_POSTURE_DENIAL").toBeUndefined();
    expect(outcomes.get("posture"), "POSTURE_REFUSAL_STILL_PUBLISHES").toMatchObject({
      outcome: "denied",
      reason: "voice_posture",
    });
  });
});

describe("a governance record attached to a safety refusal (#5711)", () => {
  const T0 = 1_797_000_000_000;
  const refusedPush = (safetyCause?: SafetyAdmissionCause): TracedCall => ({
    toolCallId: "push-1",
    tool: "Bash",
    input: { command: "git push origin main" },
    startedAt: T0,
    endedAt: T0 + 50,
    output: null,
    isError: false,
    denied: safetyCause
      ? { reason: SAFETY_ADMISSION_REFUSALS[safetyCause], safetyCause }
      : { reason: "Push refused." },
  });
  const outward: GovernanceEvent = {
    id: 3,
    sessionId: null,
    turnId: "t",
    at: T0 + 10,
    kind: "outward_action",
    schemaVersion: 1,
    actor: "interactive",
    model: null,
    profile: "governed",
    payload: {
      tool: "Bash",
      input: "git push origin main",
      inputTruncated: false,
      action: "git_push",
      target: null,
      historyRewrite: false,
      tainted: false,
      decision: "refused",
      rule: null,
    },
  } as GovernanceEvent;
  const classify = (call: TracedCall) =>
    classifyRoadblocks(
      {
        startedAt: T0,
        endedAt: T0 + 1000,
        calls: [call],
        usage: [],
        finalUsage: null,
        outcomeDetail: null,
      },
      [outward],
    );

  test("keeps the safety cause and attaches the record", () => {
    const [episode] = classify(refusedPush("evidence_changed"));
    expect(episode?.signature, "SAFETY_CAUSE_SURVIVES_OUTWARD_RECORD").toEndWith(
      "|permission_denied safety evidence_changed",
    );
    expect(episode?.eventIds).toEqual([3]);
  });

  test("any other denial still takes the record's cause", () => {
    const [episode] = classify(refusedPush());
    expect(episode?.signature).toEndWith("|permission_denied outward git_push refused");
  });
});

test("a reused call id's later refusal keeps its own cause record (#5711)", () => {
  const turn = recorded("turn-reused");
  turn.recorder.observeFrame({ type: "tool_use_start", toolUseId: "e1", toolName: "Edit" });
  turn.recorder.observeActivity({
    kind: "permission_denied",
    toolUseId: "e1",
    requestKind: "tool",
    reason: SAFETY_ADMISSION_REFUSALS.recording_pending,
  });
  turn.recorder.observeActivity({
    kind: "permission_denied",
    toolUseId: "e1",
    requestKind: "tool",
    reason: SAFETY_ADMISSION_REFUSALS.call_invalid,
  });
  turn.recorder.finish("success");
  expect(
    turn.events("approval_decision").map((event) => event.safetyCause),
    "REUSED_ID_REFUSAL_KEPT",
  ).toEqual(["recording_pending", "call_invalid"]);
});

test("a backend refusal of a card the host already withdrew records no denial (#5711)", () => {
  const turn = recorded("turn-withdrawn-then-refused");
  turn.recorder.observeFrame({ type: "tool_use_start", toolUseId: "n1", toolName: "Bash" });
  turn.recorder.onApprovalDecision("n1", "expire", "command", undefined, undefined, {
    cause: "safety_changed",
    reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
    outcome: "cancelled",
  } as never);
  turn.recorder.observeActivity({
    kind: "permission_denied",
    toolUseId: "n1",
    requestKind: "command",
    reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
  });
  turn.recorder.finish("success");
  expect(turn.events("approval_decision"), "WITHDRAWN_CARD_NOT_DENIED").toEqual([]);
});

test("a reused call id refused after its card was withdrawn keeps its own refusal record (#5711)", () => {
  const turn = recorded("turn-withdrawn-then-reused");
  turn.recorder.observeFrame({ type: "tool_use_start", toolUseId: "n1", toolName: "Bash" });
  turn.recorder.onApprovalDecision("n1", "expire", "command", undefined, undefined, {
    cause: "safety_changed",
    reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
    outcome: "cancelled",
  } as never);
  turn.recorder.observeActivity({
    kind: "permission_denied",
    toolUseId: "n1",
    requestKind: "tool",
    reason: SAFETY_ADMISSION_REFUSALS.call_invalid,
  });
  turn.recorder.finish("success");
  expect(
    turn.events("approval_decision").map((event) => event.safetyCause),
    "LATER_REFUSAL_AFTER_WITHDRAWAL_KEPT",
  ).toEqual(["call_invalid"]);
});

test("only the one report of a withdrawal is absorbed; a later refusal with the same cause is recorded (#5711)", () => {
  const turn = recorded("turn-withdrawn-same-cause");
  turn.recorder.observeFrame({ type: "tool_use_start", toolUseId: "n1", toolName: "Bash" });
  turn.recorder.onApprovalDecision("n1", "expire", "command", undefined, undefined, {
    cause: "safety_changed",
    reason: SAFETY_ADMISSION_REFUSALS.recording_pending,
    outcome: "cancelled",
  } as never);
  for (let i = 0; i < 2; i++)
    turn.recorder.observeActivity({
      kind: "permission_denied",
      toolUseId: "n1",
      requestKind: "tool",
      reason: SAFETY_ADMISSION_REFUSALS.recording_pending,
    });
  turn.recorder.finish("success");
  expect(
    turn.events("approval_decision").map((event) => event.safetyCause),
    "SECOND_SAME_CAUSE_REFUSAL_KEPT",
  ).toEqual(["recording_pending"]);
});

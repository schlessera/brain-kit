/** Which cause a safety admission refusal names, and in what order (#5711). */
import { describe, expect, test } from "bun:test";

import {
  outwardAdmissionRefusal,
  readAdmissionSafety,
  SAFETY_ADMISSION_REFUSALS,
  safetyAdmissionRefusal,
  safetyAdmissionRefusalCause,
  safetyChangeCause,
  safetySnapshotCause,
  STALE_SAFETY_ADMISSION,
  toolAdmissionSafety,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
} from "../src/server/admission-safety.js";
import { requestToolPermission } from "../src/server/permission-gate.js";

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
const LOST = { ...HEALTHY, recordingAvailable: false, operationRecordingAvailable: false };

const view = (read: () => AdmissionSafetySnapshot): AdmissionSafety => ({
  read,
  subscribe: () => () => {},
});

describe("safety admission causes (#5711)", () => {
  test("authority outranks the call's own state, which outranks recording", () => {
    expect(safetySnapshotCause({ ...LOST, authorityEpoch: "2" }, HEALTHY)).toBe(
      "authority_changed",
    );
    expect(
      safetySnapshotCause({ ...HEALTHY, recordingAvailable: false, callAdmissionValid: false }),
    ).toBe("call_invalid");
    expect(
      safetySnapshotCause({ ...HEALTHY, recordingAvailable: false, recordingPending: true }),
    ).toBe("recording_pending");
    // A pending block whose own recorder failed is a loss, not a wait.
    expect(
      safetySnapshotCause({
        ...LOST,
        recordingPending: true,
      }),
    ).toBe("recording_unavailable");
    expect(safetySnapshotCause(HEALTHY, HEALTHY)).toBeNull();
    // A legacy snapshot without the recorder detail stays conservative.
    const { operationRecordingAvailable: _detail, ...legacy } = HEALTHY;
    expect(
      safetySnapshotCause({ ...legacy, recordingAvailable: false, recordingPending: true }),
      "LEGACY_PENDING_IS_UNAVAILABLE",
    ).toBe("recording_unavailable");
  });

  test("a change cause compares against the earlier snapshot first", () => {
    expect(safetyChangeCause(HEALTHY, { ...LOST, authorityEpoch: "2" })).toBe("authority_changed");
    expect(safetyChangeCause(HEALTHY, { ...HEALTHY, policyHash: "b".repeat(64) })).toBe(
      "authority_changed",
    );
    expect(safetyChangeCause(HEALTHY, LOST)).toBe("recording_unavailable");
    expect(safetyChangeCause(HEALTHY, { ...HEALTHY, trustRevision: "2" })).toBe("evidence_changed");
    expect(safetyChangeCause(HEALTHY, HEALTHY)).toBeNull();
  });

  test("the helpers return the cause's fixed text, and an unreadable view refuses as unavailable", () => {
    expect(safetyAdmissionRefusal(view(() => LOST))).toBe(
      SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    );
    expect(
      outwardAdmissionRefusal(
        view(() => ({ ...HEALTHY, evidenceRevision: "2" })),
        HEALTHY,
      ),
    ).toBe(SAFETY_ADMISSION_REFUSALS.evidence_changed);
    const broken = view(() => {
      throw new Error("Invalid live safety revision");
    });
    expect(safetyAdmissionRefusal(broken)).toBe(SAFETY_ADMISSION_REFUSALS.recording_unavailable);
    expect(outwardAdmissionRefusal(broken, HEALTHY)).toBe(
      SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    );
    expect(() => readAdmissionSafety(broken)).toThrow(
      SAFETY_ADMISSION_REFUSALS.recording_unavailable,
    );
  });

  test("only an exact fixed text names a cause; the old name is the authority text", () => {
    expect(STALE_SAFETY_ADMISSION).toBe(SAFETY_ADMISSION_REFUSALS.authority_changed);
    for (const [cause, text] of Object.entries(SAFETY_ADMISSION_REFUSALS))
      expect(safetyAdmissionRefusalCause(text)).toBe(cause as never);
    expect(safetyAdmissionRefusalCause(` ${STALE_SAFETY_ADMISSION}`)).toBeNull();
    expect(safetyAdmissionRefusalCause(undefined)).toBeNull();
  });

  test("a host refusal's text is checked and thrown as the same fixed text", () => {
    let reads = 0;
    const shifty = new Error("unused");
    Object.defineProperty(shifty, "message", {
      get: () => (reads++ === 0 ? SAFETY_ADMISSION_REFUSALS.call_invalid : "raw host detail"),
    });
    let thrown: unknown;
    try {
      toolAdmissionSafety(
        {
          admissionSafety: view(() => HEALTHY),
          inputSafety: {
            forAdmission: () => {
              throw shifty;
            },
          },
        } as never,
        "oar-4",
        "Bash",
      );
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message, "CHECKED_TEXT_IS_THROWN").toBe(
      SAFETY_ADMISSION_REFUSALS.call_invalid,
    );
  });

  test("the bridge's decision is read once", async () => {
    let reads = 0;
    const decision = {
      get behavior() {
        reads++;
        return "deny" as const;
      },
      message: SAFETY_ADMISSION_REFUSALS.recording_pending,
    };
    const answer = await requestToolPermission(
      { admissionSafety: view(() => HEALTHY), requestPermission: async () => decision },
      { toolUseId: "oar-3", toolName: "Bash", input: { command: "ls" } },
    );
    expect(answer.behavior).toBe("deny");
    expect(reads, "DECISION_READ_ONCE").toBe(1);
  });

  test("a host denial that already names its cause keeps it after approval revalidation", async () => {
    let current = HEALTHY;
    const decision = await requestToolPermission(
      {
        admissionSafety: view(() => current),
        requestPermission: async () => {
          current = { ...HEALTHY, evidenceRevision: "2" };
          return { behavior: "deny", message: SAFETY_ADMISSION_REFUSALS.recording_pending };
        },
      },
      { toolUseId: "oar-2", toolName: "Bash", input: { command: "ls" } },
    );
    expect(decision, "CLASSIFIED_DENIAL_KEPT").toEqual({
      behavior: "deny",
      message: SAFETY_ADMISSION_REFUSALS.recording_pending,
    });
  });

  test("an approval whose authority moved while recording was lost refuses as authority_changed", async () => {
    let current = HEALTHY;
    const decision = await requestToolPermission(
      {
        admissionSafety: view(() => current),
        requestPermission: async () => {
          current = { ...LOST, authorityEpoch: "2" };
          return { behavior: "allow" };
        },
      },
      { toolUseId: "oar-1", toolName: "Bash", input: { command: "ls" } },
    );
    expect(decision, "POST_APPROVAL_AUTHORITY_FIRST").toEqual({
      behavior: "deny",
      message: SAFETY_ADMISSION_REFUSALS.authority_changed,
    });
  });
});

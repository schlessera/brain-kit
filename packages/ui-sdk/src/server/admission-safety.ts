/**
 * Host-only state. Never serialized into worker initialization or provider history.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export interface AdmissionSafetySnapshot {
  readonly evidenceRevision: string;
  readonly trustRevision: string;
  readonly authorityEpoch: string;
  readonly scope: string;
  readonly policyHash: string | null;
  readonly restricted: boolean;
  readonly recordingAvailable: boolean;
  /** Pending evidence in scope with no known loss or capacity failure. */
  readonly recordingPending?: boolean;
  /** False only for this turn recorder; true distinguishes shared safety changes. */
  readonly operationRecordingAvailable?: boolean;
  /**
   * False only when this call's own admission state is invalid (#5711) while
   * its recording is otherwise available: the id was seen under two tool
   * names, refused, given a result, lost or contradicted, or its operation is
   * done or uncertain. `recordingAvailable` is then false too. Absent on a
   * view that is not one call's own.
   */
  readonly callAdmissionValid?: boolean;
  readonly authorityCurrent: boolean;
}

/** @experimental Backend toolkit (#5256); may change before 1.0. */
export interface AdmissionSafety {
  /** Host-owned reservations only; exclusions never alter retained evidence or recorder failures. */
  read(excludedPending?: readonly string[]): AdmissionSafetySnapshot;
  /**
   * Wait at most two seconds for in-scope evidence, then recheck in the dispatching continuation.
   * Implementations should resolve yielded promises rather than reject (reporting recording loss
   * via `read().recordingAvailable === false`); callers also fail closed if a yielded wait rejects.
   */
  pendingRecording?(
    before: AdmissionSafetySnapshot | undefined,
    signal: AbortSignal | undefined,
    excludedPending?: () => readonly string[] | undefined,
  ): Iterable<Promise<void>>;
  /** Invalidation is a hint; every commit still reads synchronously. */
  subscribe(changed: () => void): () => void;
}

/**
 * Why a safety admission fence refused a call (#5711). Each cause needs a
 * different response from the agent, so each has its own fixed message:
 *
 * - `recording_pending`: evidence in scope was still being recorded when the
 *   wait ran out. Retrying is safe.
 * - `recording_unavailable`: recording is unavailable or lost, or the safety
 *   state could not be read. A retry will not help; stop and tell the user.
 * - `authority_changed`: the turn's authority epoch, scope or policy changed,
 *   or its authority ended.
 * - `call_invalid`: this call's own admission state is invalid. Retry it as a
 *   new call.
 * - `evidence_changed`: new evidence or a trust change arrived since the call
 *   was checked, so it needs a fresh decision.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export type SafetyAdmissionCause =
  | "recording_pending"
  | "recording_unavailable"
  | "authority_changed"
  | "call_invalid"
  | "evidence_changed";

/**
 * The fixed refusal text for each cause. A model reads it, so it names no
 * host, path, revision or other state: only what happened and what to do.
 * Every message says that nothing ran.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export const SAFETY_ADMISSION_REFUSALS: Readonly<Record<SafetyAdmissionCause, string>> =
  Object.freeze({
    recording_pending:
      "Safety recording was still in progress at admission. Nothing ran; retrying the same call is safe.",
    recording_unavailable:
      "Safety recording is unavailable for this turn. Nothing ran; a retry will not help, so stop and tell the user.",
    authority_changed:
      "This turn's authority, scope or policy changed before admission. Nothing ran; this turn's authority has ended.",
    call_invalid:
      "This call's own admission state is no longer valid. Nothing ran; retry it as a new call.",
    evidence_changed:
      "Evidence or trust changed since this call was checked. Nothing ran; a fresh call needs a fresh decision.",
  });

/**
 * The cause-`authority_changed` message, kept under its earlier name. Before
 * #5711 one text covered every cause; compare a reason against all of them
 * with `safetyAdmissionRefusalCause`.
 */
export const STALE_SAFETY_ADMISSION: string = SAFETY_ADMISSION_REFUSALS.authority_changed;

const CAUSE_BY_MESSAGE = new Map(
  (Object.entries(SAFETY_ADMISSION_REFUSALS) as [SafetyAdmissionCause, string][]).map(
    ([cause, message]) => [message, cause],
  ),
);

/**
 * The cause whose fixed message `reason` is exactly, or null for any other
 * text. Only an exact match counts, so text that merely quotes a message
 * attributes nothing.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function safetyAdmissionRefusalCause(reason: unknown): SafetyAdmissionCause | null {
  return typeof reason === "string" ? (CAUSE_BY_MESSAGE.get(reason) ?? null) : null;
}

/**
 * Reports a backend's refusal of a tool call on the activity side channel when
 * its reason is one of the fixed safety admission messages, so the host's
 * refusal record carries its cause (#5711). Any other reason reports nothing.
 * Call it once per refused admission, before returning the refusal. Never
 * throws: observability must not break the refusal it reports.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function reportSafetyRefusal(
  bridge: Pick<import("./backend.js").BackendBridge, "activity"> | null | undefined,
  toolUseId: string,
  reason: unknown,
): void {
  if (typeof reason !== "string" || safetyAdmissionRefusalCause(reason) === null) return;
  try {
    bridge?.activity?.({ kind: "permission_denied", toolUseId, requestKind: "tool", reason });
  } catch {
    // The refusal stands whether or not anyone recorded it.
  }
}

/**
 * Why `now` refuses admission when compared with `before`, or null when it
 * does not. Authority is checked first, then this call's own state, then
 * recording. A pending-only block whose own recorder is known healthy is
 * `recording_pending`; any other loss, or a snapshot without that detail, is
 * `recording_unavailable`.
 */
export function safetySnapshotCause(
  now: AdmissionSafetySnapshot | undefined,
  before?: AdmissionSafetySnapshot,
): SafetyAdmissionCause | null {
  if (!now) return null;
  if (!sameAuthority(now, before)) return "authority_changed";
  if (now.recordingAvailable) return null;
  if (now.callAdmissionValid === false) return "call_invalid";
  // A snapshot without the recorder detail stays conservative: unavailable.
  return now.recordingPending === true && now.operationRecordingAvailable === true
    ? "recording_pending"
    : "recording_unavailable";
}

/**
 * Why `now` differs from `before` for a fence that requires the same safety
 * admission: an unavailable snapshot's own cause first, then any other change
 * (evidence, trust, restriction or recorder detail) as `evidence_changed`.
 */
export function safetyChangeCause(
  before: AdmissionSafetySnapshot,
  now: AdmissionSafetySnapshot,
): SafetyAdmissionCause | null {
  return (
    safetySnapshotCause(now, before) ??
    (sameSafetyAdmission(before, now) ? null : "evidence_changed")
  );
}

export function sameSafetyAdmission(
  a: AdmissionSafetySnapshot,
  b: AdmissionSafetySnapshot,
): boolean {
  return (
    a.evidenceRevision === b.evidenceRevision &&
    a.trustRevision === b.trustRevision &&
    a.authorityEpoch === b.authorityEpoch &&
    a.scope === b.scope &&
    a.policyHash === b.policyHash &&
    a.restricted === b.restricted &&
    a.operationRecordingAvailable === b.operationRecordingAvailable &&
    a.recordingAvailable === b.recordingAvailable &&
    a.authorityCurrent === b.authorityCurrent
  );
}

export function sameAuthority(
  now: AdmissionSafetySnapshot,
  before?: AdmissionSafetySnapshot,
): boolean {
  return (
    now.authorityCurrent &&
    (!before ||
      (now.scope === before.scope &&
        now.policyHash === before.policyHash &&
        now.authorityEpoch === before.authorityEpoch))
  );
}

/**
 * Call in the dispatching continuation, after its last await.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function safetyAdmissionRefusal(
  safety: AdmissionSafety | undefined,
  before?: AdmissionSafetySnapshot,
): string | null {
  if (!safety) return null;
  try {
    return safetySnapshotRefusal(safety.read(), before);
  } catch {
    return SAFETY_ADMISSION_REFUSALS.recording_unavailable;
  }
}

export function safetySnapshotRefusal(
  now: AdmissionSafetySnapshot | undefined,
  before?: AdmissionSafetySnapshot,
): string | null {
  const cause = safetySnapshotCause(now, before);
  return cause ? SAFETY_ADMISSION_REFUSALS[cause] : null;
}

/**
 * The concrete host owns exclusions. A backend cannot invent one.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function toolAdmissionSafety(
  bridge: import("./backend.js").BackendBridge | null | undefined,
  toolUseId: string,
  toolName: string,
): AdmissionSafety | undefined {
  const root = bridge?.admissionSafety;
  if (!root || !bridge?.inputSafety?.forAdmission) return root;
  try {
    return bridge.inputSafety.forAdmission(toolUseId, toolName, root);
  } catch (error) {
    // A host refusal that already names its cause keeps it, read once and thrown
    // as the checked text; any other host error text never reaches the model (#5711).
    const message = error instanceof Error ? error.message : undefined;
    const cause = safetyAdmissionRefusalCause(message);
    throw new Error(SAFETY_ADMISSION_REFUSALS[cause ?? "recording_unavailable"]);
  }
}

/**
 * Reads an admission view, turning a read that throws into the fixed
 * `recording_unavailable` refusal, so no host error text reaches the model
 * (#5711). Returns undefined without a view.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function readAdmissionSafety(
  safety: AdmissionSafety | undefined,
): AdmissionSafetySnapshot | undefined {
  if (!safety) return undefined;
  try {
    return safety.read();
  } catch {
    throw new Error(SAFETY_ADMISSION_REFUSALS.recording_unavailable);
  }
}

// Concrete host settlement proof only. Never serialized or supplied by a worker.
const settledAdmissions = new WeakMap<AdmissionSafety, Map<string, string>>();
/** The host calls this only after proving that the revision delta consists of
 * the exact sibling occurrences whose recording it awaited. This is no grant;
 * dispatch still checks live recording, authority, trust and recipient policy. */
export function retainSettledAdmission(
  safety: AdmissionSafety,
  before: AdmissionSafetySnapshot,
  after: AdmissionSafetySnapshot,
): void {
  if (
    !before.recordingAvailable ||
    !after.recordingAvailable ||
    !sameAuthority(after, before) ||
    after.trustRevision !== before.trustRevision
  )
    return;
  let revisions = settledAdmissions.get(safety);
  if (!revisions) {
    revisions = new Map();
    settledAdmissions.set(safety, revisions);
  }
  for (const [prior, next] of revisions)
    if (next === before.evidenceRevision) revisions.set(prior, after.evidenceRevision);
  if (revisions.size >= 64 && !revisions.has(before.evidenceRevision))
    revisions.delete(revisions.keys().next().value!);
  revisions.set(before.evidenceRevision, after.evidenceRevision);
}

/**
 * Strict outward fence after the last host wait; own input is excluded only by the host view.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export function outwardAdmissionRefusal(
  safety: AdmissionSafety | undefined,
  before?: AdmissionSafetySnapshot,
): string | null {
  if (!safety) return null;
  try {
    const now = safety.read(),
      unavailable = safetySnapshotRefusal(now, before);
    return (
      unavailable ??
      (before &&
      ((now.evidenceRevision !== before.evidenceRevision &&
        settledAdmissions.get(safety)?.get(before.evidenceRevision) !== now.evidenceRevision) ||
        now.trustRevision !== before.trustRevision)
        ? SAFETY_ADMISSION_REFUSALS.evidence_changed
        : null)
    );
  } catch {
    return SAFETY_ADMISSION_REFUSALS.recording_unavailable;
  }
}

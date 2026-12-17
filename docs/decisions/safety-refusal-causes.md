# Safety admission refusals name their cause

**Ruling (#5711, 2026-12-17).** A safety admission fence refuses with one fixed
text per cause instead of one text for every cause, and the host records the
cause on its refusal record.

## Why

One text ("Safety or authority changed before admission") covered a pending
recording, a lost recorder, an ended authority, a call whose own admission
state is invalid and an evidence or trust change. Those need different
responses: a pending recording clears and a retry works, a lost recorder or an
ended authority does not. In #5689 an agent retried the same refused call
until it gave up, and nobody could tell from the text which cause it was.

## What was decided

- Five causes (`SafetyAdmissionCause`, `packages/ui-sdk/src/server/admission-safety.ts`),
  classified from the snapshot by `safetySnapshotCause` in one order: authority
  first, then a `callAdmissionValid: false` snapshot as the call's own state,
  then recording (pending-only with a healthy own recorder, or unavailable).
  The host's causal view sets `callAdmissionValid: false` only when the call's
  own state is the sole recording block, so on the host a pending or lost
  recording keeps its cause; a retry as a new call then meets the same
  recording state. Evidence and trust changes come last, from the fences that
  compare snapshots.
- Each text is fixed, says that nothing ran and names no state detail, because
  a model that may be prompt-injected reads it.
- `STALE_SAFETY_ADMISSION` stays as the `authority_changed` text rather than a
  deprecated alias of all five, so existing imports keep compiling and keep a
  meaning; callers that want "any safety refusal" match the cause.
- A read that throws refuses as `recording_unavailable`, with the fixed text in
  place of the host's error message.
- Backends report the refusal on the existing `permission_denied` activity
  event rather than a new event kind. The host reads the cause only from an
  exact fixed text, so tool output that quotes one attributes nothing.

## Rejected

- Carrying the cause in a new field on the deny result: every runtime's deny
  shape would change, and the model would still see one text.
- Changing when any fence refuses. Out of scope: every allow and deny stays
  the same.

/**
 * The parts of a draft save as a client wrote them, checked: shared by
 * `PUT /api/drafts/:draftId` and `draft_save_and_send` (#6281).
 */
import {
  SESSION_DRAFT_LIMITS,
  type DraftOutgoing,
  type DraftSnapshotWrite,
} from "@schlessera/brain-ui-sdk/protocol";

import { DraftError, invalid } from "./errors.js";
import type { SaveDraftInput } from "./store.js";

/** Most outgoing snapshots one save lists (#3588). */
export const MAX_SNAPSHOTS = SESSION_DRAFT_LIMITS.maxOutgoingSnapshots ?? 10;
const MAX_REFERENCE_CHARS = 256;
const DRAFT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
export const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

export function checkedDraftId(id: string): string {
  if (!DRAFT_ID.test(id)) throw invalid("The draft id is malformed.");
  return id;
}

export function preconditionRequired(): DraftError {
  return new DraftError(428, {
    error: "DRAFT_PRECONDITION_REQUIRED",
    message: "Send If-Match with the revision you edited (0 to create).",
  });
}

export function checkedIdempotencyKey(key: string | undefined): string {
  if (!key || !IDEMPOTENCY_KEY.test(key))
    throw invalid("Send an Idempotency-Key of 1–128 letters, digits or ._:-");
  return key;
}

export function reference(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_REFERENCE_CHARS ||
    CONTROL.test(value)
  ) {
    throw invalid(`${label} must be a short identifier.`);
  }
  return value;
}

const FILE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function fileIdList(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 10 ||
    value.some((id) => typeof id !== "string" || !FILE_ID.test(id))
  ) {
    throw invalid(`${label} must be an array of at most 10 file ids.`);
  }
  return value as string[];
}

/** What a save's body stores (`DraftSaveRequest`), or a 400. */
export function draftSaveContent(
  body: Record<string, unknown>,
): Omit<SaveDraftInput, "ifMatch" | "idempotencyKey"> {
  const { sessionId, text, attachmentIds, fileIds, outgoing, snapshots } = body;
  if (sessionId !== null) reference(sessionId, "sessionId");
  if (typeof text !== "string") throw invalid("text must be a string.");
  if (
    !Array.isArray(attachmentIds) ||
    attachmentIds.some((id) => typeof id !== "string" || !DRAFT_ID.test(id))
  ) {
    throw invalid("attachmentIds must be an array of attachment ids.");
  }
  const files = fileIds === undefined ? undefined : fileIdList(fileIds, "fileIds");
  let snapshot: DraftOutgoing | null | undefined;
  if (outgoing === null) snapshot = null;
  else if (outgoing !== undefined) {
    if (!outgoing || typeof outgoing !== "object" || Array.isArray(outgoing))
      throw invalid("outgoing must be an object or null.");
    const o = outgoing as Record<string, unknown>;
    if (typeof o.text !== "string") throw invalid("outgoing.text must be a string.");
    if (o.state !== "held" && o.state !== "dispatched")
      throw invalid("outgoing.state must be held or dispatched.");
    snapshot = {
      requestId: reference(o.requestId, "outgoing.requestId"),
      text: o.text,
      fileIds: fileIdList(o.fileIds, "outgoing.fileIds"),
      state: o.state,
    };
  }
  let list: DraftSnapshotWrite[] | undefined;
  if (snapshots !== undefined) {
    if (outgoing !== undefined) throw invalid("Send either outgoing or snapshots, not both.");
    if (!Array.isArray(snapshots) || snapshots.length > MAX_SNAPSHOTS)
      throw invalid(`snapshots must be an array of at most ${MAX_SNAPSHOTS} snapshots.`);
    list = snapshots.map((item, i) => {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw invalid(`snapshots[${i}] must be an object.`);
      const o = item as Record<string, unknown>;
      if (typeof o.text !== "string") throw invalid(`snapshots[${i}].text must be a string.`);
      if (o.state !== "held" && o.state !== "returned" && o.state !== "dispatched")
        throw invalid(`snapshots[${i}].state must be held, returned or dispatched.`);
      return {
        snapshotId: reference(o.snapshotId, `snapshots[${i}].snapshotId`),
        requestId: reference(o.requestId, `snapshots[${i}].requestId`),
        text: o.text,
        fileIds: fileIdList(o.fileIds, `snapshots[${i}].fileIds`),
        state: o.state,
      };
    });
  }
  return {
    sessionId: sessionId as string | null,
    text,
    attachmentIds: attachmentIds as string[],
    ...(files !== undefined ? { fileIds: files } : {}),
    ...(snapshot !== undefined ? { outgoing: snapshot } : {}),
    ...(list !== undefined ? { snapshots: list } : {}),
  };
}

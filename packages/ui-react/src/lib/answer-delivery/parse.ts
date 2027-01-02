import {
  clientAskUserFormResponseSchema,
  clientAskUserListResponseSchema,
  clientAskUserRankResponseSchema,
  clientAskUserResponseSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import { answerFrame, type QueuedAnswer } from "./types.js";

const ANSWER_FRAME_SCHEMAS: Record<string, { safeParse(value: unknown): { success: boolean } }> = {
  ask_user_response: clientAskUserResponseSchema,
  ask_user_list_response: clientAskUserListResponseSchema,
  ask_user_rank_response: clientAskUserRankResponseSchema,
  ask_user_form_response: clientAskUserFormResponseSchema,
};

const KINDS = new Set(["ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"]);
const MAX_ID = 128;
const isId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_ID;

/** A stored record, if it is a well-formed answer this client could send. */
export function parseQueuedAnswer(raw: unknown): QueuedAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || !isId(r.submissionId) || !isId(r.principalKey) || !isId(r.requestId))
    return null;
  if (r.sessionId !== null && !isId(r.sessionId)) return null;
  if (r.turnId !== null && !isId(r.turnId)) return null;
  if (typeof r.submittedAt !== "number" || !Number.isFinite(r.submittedAt)) return null;
  if (typeof r.sent !== "boolean") return null;
  const payload = r.payload as Record<string, unknown> | null;
  if (!payload || typeof payload !== "object" || !KINDS.has(payload.kind as string)) return null;
  if (
    payload.kind === "ask_user_form" &&
    (!Array.isArray(payload.visibleNodes) ||
      !payload.visibleNodes.every((n) => typeof n === "string"))
  )
    return null;
  if (
    payload.kind === "ask_user" &&
    payload.typed !== undefined &&
    typeof payload.typed !== "boolean"
  )
    return null;
  const item = raw as QueuedAnswer;
  return validAnswerFrame(item) ? item : null;
}

/** Check the same wire schema before admission and on restore. The client
 * mints a submission ID only after validation and may learn the turn later. */
export function validAnswerFrame(
  item: Pick<QueuedAnswer, "requestId" | "sessionId" | "payload"> & {
    submissionId?: string;
    turnId?: string | null;
  },
): boolean {
  if (!item.payload || !KINDS.has(item.payload.kind)) return false;
  const frame = answerFrame({
    ...item,
    submissionId: item.submissionId ?? "pending",
    turnId: item.turnId ?? "pending",
  });
  return ANSWER_FRAME_SCHEMAS[frame.type]?.safeParse(frame).success ?? false;
}

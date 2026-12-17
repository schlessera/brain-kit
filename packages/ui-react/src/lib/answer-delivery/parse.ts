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
  // The frame it would become must pass the same boundary the host applies.
  const frame = answerFrame({ ...item, turnId: item.turnId ?? "pending" });
  const schema = ANSWER_FRAME_SCHEMAS[frame.type];
  return schema ? (schema.safeParse(frame).success ? item : null) : null;
}

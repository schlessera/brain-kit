import {
  FOLLOW_UP_ACTIONS_CAPABILITY,
  FOLLOW_UP_WITHDRAWN_REASON,
  type FollowUpRefusalCode,
} from "@schlessera/brain-ui-sdk/protocol";
import { acceptAfterWithdrawal } from "../recovery.js";
import { mayActOnSession } from "../session-recovery.js";
import type { ClientMessageHandler } from "./context.js";

const REFUSALS: Record<FollowUpRefusalCode, string> = {
  started: "Its turn has already started.",
  not_pending: "This follow-up is no longer pending.",
};

/**
 * Delete one pending follow-up before the agent receives it (#6568). It leaves
 * the queue exactly as one a cancel drops: its lease settles the work and the
 * late answer it carries, and its bytes and references go with the entry.
 */
export const handleFollowUpWithdraw: ClientMessageHandler<"follow_up_withdraw"> = (
  { host, ws, connection },
  { sessionId, followUpId },
) => {
  // A client that cannot read the refusal is not offered the change.
  if (connection.capabilities?.[FOLLOW_UP_ACTIONS_CAPABILITY] !== true) return;
  // A chat outside the caller's account is answered as an unknown one is (#5931).
  const taken = mayActOnSession(host, sessionId, connection.authorization.principalId)
    ? host.coordinator.takeFollowUp(sessionId, followUpId)
    : { refused: "not_pending" as const };
  if ("refused" in taken) {
    host.sendMessage(ws, {
      type: "follow_up_refused",
      sessionId,
      followUpId,
      action: "withdraw",
      code: taken.refused,
      message: REFUSALS[taken.refused],
    });
    return;
  }
  const { entry } = taken;
  entry.releaseAuthorization();
  host.coordinator.queueChanged(sessionId, {
    dropped: { entries: [entry], reason: FOLLOW_UP_WITHDRAWN_REASON },
  });
  acceptAfterWithdrawal(host, sessionId, entry.revision);
};

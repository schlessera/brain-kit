import type { BrainUiServices } from "../root.js";
import type { SubmitAnswer } from "./answer-delivery/manager.js";
import { deliveryFor } from "./answer-delivery/types.js";
import { watchSignIn } from "./auth-lock.js";
import { followDraftTarget } from "./draft-target.js";

/**
 * Text that left a draft for an answer still being admitted (#1051). Take the
 * hold before the draft is emptied, and call it once with the outcome: a merge
 * puts the text back beside whatever the draft holds by then, under the id it
 * has by then. Without one, or once the sign-in it was typed in has ended or
 * its chat is gone (#3231), the draft is left alone.
 */
export function holdAnswerDraft(
  root: Pick<BrainUiServices, "stores" | "authLock">,
  draftId: string,
  answer: Pick<SubmitAnswer, "requestId" | "sessionId" | "turnId">,
): (merge?: (current: string) => string) => void {
  const { chat, deletions } = root.stores;
  const target = followDraftTarget(root.stores.drafts, draftId, answer.sessionId);
  const signedOut = watchSignIn(root.authLock);
  const { loginEpoch } = deletions.getState();
  const gone = (key: string | null) => key !== null && deletions.hidden(key);
  return (merge) => {
    target.dispose();
    if (!merge || signedOut() || deletions.getState().loginEpoch !== loginEpoch) return;
    // A sign-out in another tab ends the answer before this page is told.
    if (deliveryFor(chat.getState().deliveries, answer)?.state === "signedOut") return;
    const to = target.current();
    if (gone(answer.sessionId) || gone(to.sessionId)) return;
    const drafts = root.stores.drafts.getState();
    drafts.edit(to.draftId, to.sessionId, { text: merge(drafts.drafts[to.draftId]?.text ?? "") });
  };
}

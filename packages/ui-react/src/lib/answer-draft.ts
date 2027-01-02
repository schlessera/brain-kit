import type { BrainUiServices } from "../root.js";
import { watchSignIn } from "./auth-lock.js";
import { followDraftTarget } from "./draft-target.js";

/**
 * Text that left a draft for an answer still being admitted (#1051). Take the
 * hold before the draft is emptied, and call it once with the outcome: a merge
 * puts the text back beside whatever the draft holds by then, under the id it
 * has by then. Without one, or once the sign-in it was typed in has ended,
 * the draft is left alone.
 */
export function holdAnswerDraft(
  root: Pick<BrainUiServices, "stores" | "authLock">,
  draftId: string,
  sessionId: string | null,
): (merge?: (current: string) => string) => void {
  const target = followDraftTarget(root.stores.drafts, draftId, sessionId);
  const signedOut = watchSignIn(root.authLock);
  return (merge) => {
    target.dispose();
    if (!merge || signedOut()) return;
    const to = target.current();
    const drafts = root.stores.drafts.getState();
    drafts.edit(to.draftId, to.sessionId, { text: merge(drafts.drafts[to.draftId]?.text ?? "") });
  };
}

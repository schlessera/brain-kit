import { createContext, useContext, useLayoutEffect, useState } from "react";

/** A history page can move a live question between message bubbles. Keep
 * its unsent choices through that remount, only for this exchange object.
 * Standalone cards and lists embedded in a form keep their own state. */
export const AskDraftOwner = createContext<object | null>(null);

export function useAskDraft<T>(drafts: WeakMap<object, T> | null, initial: () => T) {
  const owner = useContext(AskDraftOwner);
  const state = useState<T>(() => (owner && drafts?.get(owner)) ?? initial());
  const [value] = state;
  useLayoutEffect(() => {
    if (owner) drafts?.set(owner, value);
  }, [drafts, owner, value]);
  return state;
}

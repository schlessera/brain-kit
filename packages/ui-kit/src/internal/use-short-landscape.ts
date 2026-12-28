import { useSyncExternalStore } from "react";

/** The capture layout's landscape condition; `components.css` states the same query. */
const QUERY = "(orientation: landscape) and (max-height: 480px)";

/** Whether a phone lies on its side: the capture layout's controls form a right-hand column. */
export function useShortLandscape(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(QUERY);
      query.addEventListener("change", changed);
      return () => query.removeEventListener("change", changed);
    },
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}

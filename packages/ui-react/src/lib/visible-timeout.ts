/** One step of a chained poll. Hold the deadline while hidden so a return
 * cannot shorten a provider's backoff or replay missed ticks. */
export function visibleTimeout(run: () => void, ms: number): () => void {
  const page = typeof document === "undefined" ? undefined : document;
  const due = Date.now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    page?.removeEventListener("visibilitychange", changed);
  };
  const fire = () => {
    if (page?.visibilityState === "hidden") return;
    stop();
    run();
  };
  const changed = () => {
    clearTimeout(timer);
    if (page?.visibilityState !== "hidden")
      timer = setTimeout(fire, Math.max(0, Math.min(ms, due - Date.now())));
  };
  page?.addEventListener("visibilitychange", changed);
  if (page?.visibilityState !== "hidden") timer = setTimeout(fire, ms);
  return stop;
}

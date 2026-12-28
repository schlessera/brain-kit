function scheduleTimeout(run: () => void, ms: number) {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
}

/** One step of a chained poll. Keep a monotonic deadline while hidden so a
 * clock correction cannot shorten a provider's backoff or replay missed ticks. */
export function visibleTimeout(
  run: () => void,
  ms: number,
  schedule = scheduleTimeout,
): () => void {
  const page = typeof document === "undefined" ? undefined : document;
  const due = performance.now() + ms;
  let cancel: (() => void) | undefined;
  const stop = () => {
    cancel?.();
    page?.removeEventListener("visibilitychange", changed);
  };
  const fire = () => {
    if (page?.visibilityState === "hidden") return;
    stop();
    run();
  };
  const changed = () => {
    cancel?.();
    cancel = undefined;
    if (page?.visibilityState !== "hidden")
      cancel = schedule(fire, Math.max(0, due - performance.now()));
  };
  page?.addEventListener("visibilitychange", changed);
  if (page?.visibilityState !== "hidden") cancel = schedule(fire, ms);
  return stop;
}

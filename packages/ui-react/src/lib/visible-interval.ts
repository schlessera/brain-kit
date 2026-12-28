/** Keep an interval only while its page is visible. The caller owns the
 * initial read and decides whether a return needs an immediate refresh. */
export function visibleInterval(run: () => void, ms: number, refreshOnReturn = false): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  const sync = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      clearInterval(timer);
      timer = undefined;
    } else if (timer === undefined) {
      timer = setInterval(run, ms);
    }
  };
  const changed = () => {
    sync();
    if (refreshOnReturn && timer !== undefined) run();
  };
  sync();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", changed);
  return () => {
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", changed);
  };
}

import type { BrainUiServices } from "../root.js";
import { createConnectionLog, type ConnectionLog } from "../stores/connection-log.js";

// Beside the root's stores, not in them: the log outlives the reset of
// account data on a lock, and holds none of it.
const logs = new WeakMap<object, ConnectionLog>();

/** @internal The one log of a root's connection (#577). */
export function connectionLogOf(root: Pick<BrainUiServices, "stores">): ConnectionLog {
  let log = logs.get(root.stores);
  if (!log) {
    log = createConnectionLog({
      page: {
        hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
        online: typeof navigator === "undefined" ? null : (navigator.onLine ?? null),
      },
    });
    logs.set(root.stores, log);
  }
  return log;
}

/**
 * Feed a root's log from the browser and the connection store, until the
 * returned function is called. Attached before the socket's own listeners, so
 * a return to the page is logged before anything the socket finds out then.
 */
export function observeConnection(root: Pick<BrainUiServices, "stores">): () => void {
  const log = connectionLogOf(root);
  const stops = [
    root.stores.connection.subscribe(({ lastError }, before) => {
      if (lastError && lastError !== before.lastError) log.error(lastError.code);
    }),
  ];
  const listen = (target: EventTarget, type: string, heard: () => void) => {
    target.addEventListener(type, heard);
    stops.push(() => target.removeEventListener(type, heard));
  };
  if (typeof window !== "undefined") {
    listen(window, "online", () => log.network(true));
    listen(window, "offline", () => log.network(false));
  }
  if (typeof document !== "undefined") {
    const visibility = () => log.visibility(document.visibilityState === "hidden");
    listen(document, "visibilitychange", visibility);
    listen(document, "freeze", () => log.lifecycle(true));
    listen(document, "resume", () => {
      log.lifecycle(false);
      visibility();
    });
  }
  return () => {
    for (const stop of stops.splice(0)) stop();
  };
}

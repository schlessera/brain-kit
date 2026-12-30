import { visibleInterval } from "./visible-interval.js";

type ShareChange = { type: "share-stashed" | "share-settled"; id: string };

/** Both the lazy composer gate and the loaded intake must notice a new share.
 * Messages are hints only. Re-read durable state before acting on them. */
export function watchShareChanges(
  account: string,
  signal: AbortSignal,
  read: () => Promise<void>,
): (change: ShareChange) => void {
  let scanning = false;
  let again = false;
  const scan = async () => {
    if (scanning) {
      // A claim can race the last list in this scan.
      again = true;
      return;
    }
    scanning = true;
    try {
      do {
        again = false;
        await read();
      } while (again && !signal.aborted);
    } finally {
      scanning = false;
    }
  };
  const channel =
    typeof window.BroadcastChannel === "function"
      ? new window.BroadcastChannel(`brain-ui:share-review:${account}`)
      : undefined;
  if (channel)
    channel.onmessage = ({ data }) => {
      if (
        (data?.type === "share-stashed" || data?.type === "share-settled") &&
        typeof data.id === "string"
      )
        void scan();
    };
  const stop = visibleInterval(scan, 60_000, true);
  signal.addEventListener(
    "abort",
    () => {
      channel?.close();
      stop();
    },
    { once: true },
  );
  void scan();
  return (change) => {
    if (!signal.aborted) channel?.postMessage(change);
  };
}

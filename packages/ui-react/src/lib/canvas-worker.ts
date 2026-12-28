/** Only stops a worker that hangs: a 48-megapixel photo on a slow phone takes far less. */
const WORKER_DEADLINE_MS = 60_000;

/**
 * Sends `message` to a new worker that runs `source`, and resolves with its
 * first answer, or `null` when it could not give one (#6582).
 *
 * The worker is stopped once it has answered, which frees the pictures it
 * decoded whatever happened to it. A `null` means the caller does the work on
 * the page: the browser may have no worker canvas, or the page's content
 * security policy may refuse the worker.
 */
export async function askWorker<Answer>(source: string, message: unknown): Promise<Answer | null> {
  if (typeof OffscreenCanvas === "undefined") return null;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  let worker: Worker | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const running = (worker = new Worker(url));
    return await new Promise((resolve) => {
      deadline = setTimeout(() => resolve(null), WORKER_DEADLINE_MS);
      running.onmessage = ({ data }: MessageEvent<Answer | null>) => resolve(data);
      running.onerror = (event) => {
        event.preventDefault();
        resolve(null);
      };
      running.postMessage(message);
    });
  } catch {
    // A content security policy can refuse the worker. The page does the work.
    return null;
  } finally {
    clearTimeout(deadline);
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}

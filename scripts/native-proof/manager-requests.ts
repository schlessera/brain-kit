/**
 * The native manager served with a record of every request that reached it (#4048).
 *
 * The manager's own trace starts once a request holds its one lock. A request
 * whose client gives up while it queues never gets there, so on its own that
 * trace shows nothing for exactly the call that timed out. This records the
 * arrival, the lost client and the end around the manager's `run`, and leaves
 * what the manager does to the manager.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  bindNativeBrainSocket,
  createNativeBrainManager,
  type NativeBrainManagerConfig,
} from "../../packages/host-runtime/src/server/native-brain-manager.js";
import {
  NativeBrainManagerError,
  type NativeManagerRequest,
} from "../../packages/host-runtime/src/server/native-brain-manager-protocol.js";
import type { ManagerSpan } from "./observation-phases.js";

/** One request, on the spans' clock. No identity, path, payload or message is kept. */
export interface ManagerRequest {
  operation: string;
  /** The `request` number of its spans; null while it has none. */
  request: number | null;
  arrivedAt: number;
  /** When the manager's side saw the client gone, before the operation ended. */
  abortedAt: number | null;
  endedAt: number | null;
  /** `never`: it ended without the lock, so it did nothing. `unknown`: it had not ended. */
  lock: "acquired" | "never" | "unknown";
  /** `answered`: the manager returned a response, received or not. `unknown`: it had not ended. */
  outcome: "answered" | "failed" | "unknown";
  /** Why it failed: the manager's own code, `aborted` for a lost client, `unexpected` otherwise. */
  code: string | null;
}
interface Runner {
  run(request: NativeManagerRequest, signal?: AbortSignal): Promise<Response>;
}

const clock = () => performance.timeOrigin + performance.now();

export function recordManagerRequests() {
  const requests: ManagerRequest[] = [],
    spans: ManagerSpan[] = [],
    current = new AsyncLocalStorage<ManagerRequest>();
  return {
    requests,
    spans,
    /** The manager's trace option. It reports the lock from inside the request that took it. */
    trace(span: ManagerSpan) {
      spans.push(span);
      const entry = current.getStore();
      if (span.phase !== "lock_wait" || !entry) return;
      entry.request = span.request;
      entry.lock = "acquired";
    },
    record(manager: Runner): Runner {
      return {
        async run(request, signal) {
          const entry: ManagerRequest = {
            operation: request.operation,
            request: null,
            arrivedAt: clock(),
            abortedAt: null,
            endedAt: null,
            lock: "unknown",
            outcome: "unknown",
            code: null,
          };
          requests.push(entry);
          const lost = () => (entry.abortedAt = clock());
          if (signal?.aborted) lost();
          else signal?.addEventListener("abort", lost, { once: true });
          try {
            const response = await current.run(entry, () => manager.run(request, signal));
            entry.outcome = "answered";
            return response;
          } catch (error) {
            entry.outcome = "failed";
            entry.code =
              error instanceof NativeBrainManagerError
                ? error.code
                : signal?.aborted && error === signal.reason
                  ? "aborted"
                  : "unexpected";
            throw error;
          } finally {
            signal?.removeEventListener("abort", lost);
            entry.endedAt = clock();
            if (entry.lock === "unknown") entry.lock = "never";
          }
        },
      };
    },
  };
}

/** `serveNativeBrainManager`, from its own two parts, with the record in between. */
export async function serveRecordedManager(config: NativeBrainManagerConfig) {
  const { requests, spans, trace, record } = recordManagerRequests(),
    fixed = Object.freeze({ ...config }),
    manager = await createNativeBrainManager(fixed, { trace });
  let server: ReturnType<typeof bindNativeBrainSocket>;
  try {
    server = bindNativeBrainSocket(fixed.socketPath, fixed.appGid, record(manager));
  } catch (error) {
    await manager.close();
    throw error;
  }
  return {
    requests,
    spans,
    async close() {
      server.stop(true);
      await manager.close();
    },
  };
}

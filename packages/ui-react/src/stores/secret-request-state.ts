import { createStore } from "zustand/vanilla";

/**
 * The open secret capture requests (#5703), oldest first. What the agent
 * asked for and where the value may go; never the value itself, which lives
 * only in the card's own input until it is posted to the host. Nothing here
 * persists.
 */
export interface SecretRequest {
  requestId: string;
  name: string;
  purpose: string;
  origins: string[];
  placement: string;
  existing: { origins: string[]; placement: string; updatedAt: string } | null;
  /** Relative to the API base. */
  submitPath: string;
  /** Relative to the API base. */
  declinePath: string;
  turnId?: string;
}

export interface SecretRequestState {
  /** The request the card shows: the oldest still open. */
  request: SecretRequest | null;
  queue: SecretRequest[];
  open: (request: SecretRequest) => void;
  /** Close `requestId` only: an answer never closes another request. */
  close: (requestId: string) => void;
}

export function createSecretRequestStore() {
  return createStore<SecretRequestState>((set, get) => {
    const settle = (queue: SecretRequest[]) => set({ queue, request: queue[0] ?? null });
    return {
      request: null,
      queue: [],
      // A card re-sent after a reconnect keeps its place in the queue.
      open: (request) => {
        const queue = get().queue;
        settle(
          queue.some((r) => r.requestId === request.requestId)
            ? queue.map((r) => (r.requestId === request.requestId ? request : r))
            : [...queue, request],
        );
      },
      close: (requestId) => settle(get().queue.filter((r) => r.requestId !== requestId)),
    };
  });
}

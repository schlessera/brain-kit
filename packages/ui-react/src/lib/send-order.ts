import type { BrainUiServices } from "../root.js";
import type { ChatMessage } from "../stores/chat-state.js";

type Rows = readonly ChatMessage[];
type Stores = Pick<BrainUiServices["stores"], "chat" | "drafts" | "followUp">;

const orders = new WeakMap<object, Map<string, Rows>>();

/**
 * What the chat had drawn when this page sent the message, while its receipt
 * is still out. A clock does not say which of two rows came first: they can
 * share a millisecond, a clock can go back, and a replay draws an old row anew
 * (#577). Undefined when the page did not know the chat's rows then.
 */
export const sentBelow = (stores: Stores, requestId: string): Rows | undefined =>
  orders.get(stores)?.get(requestId);

/** Follows this root's messages from when they are sent until they are settled. */
export function followSends(stores: Stores): () => void {
  const below = new Map<string, Rows>();
  orders.set(stores, below);
  const waits = (requestId: string) =>
    ["pending", "unconfirmed"].includes(stores.drafts.getState().sends[requestId]?.state ?? "");
  const queued = (requestId: string) =>
    Object.values(stores.followUp.getState().local).some((entries) =>
      entries.some((entry) => entry.requestId === requestId),
    );
  const drawn = (sessionId: string | null): Rows | undefined => {
    const chat = stores.chat.getState();
    if (sessionId === null) return chat.draft?.messages ?? [];
    const buffer = chat.buffers[sessionId];
    // While it is read, the host has more rows than those that have arrived.
    return buffer?.historyConfirmed && !chat.historyReplaying[sessionId]
      ? buffer.messages
      : undefined;
  };
  const note = (requestId: string, sessionId: string | null) => {
    const rows = drawn(sessionId);
    if (rows) below.set(requestId, rows);
  };
  const forget = () => {
    for (const requestId of below.keys())
      if (!waits(requestId) && !queued(requestId)) below.delete(requestId);
  };
  const stop = [
    stores.drafts.subscribe(({ sends }, before) => {
      if (sends === before.sends) return;
      // One that is already unconfirmed was sent by an earlier page.
      for (const { requestId, sessionId, state } of Object.values(sends))
        if (state === "pending" && !before.sends[requestId]) note(requestId, sessionId);
      forget();
    }),
    stores.followUp.subscribe(({ local }, before) => {
      if (local === before.local) return;
      for (const [sessionId, entries] of Object.entries(local))
        for (const { requestId } of entries)
          if (!waits(requestId) && !before.local[sessionId]?.some((e) => e.requestId === requestId))
            note(requestId, sessionId);
      forget();
    }),
  ];
  return () => {
    for (const end of stop) end();
    orders.delete(stores);
  };
}

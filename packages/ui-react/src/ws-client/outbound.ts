import {
  DRAFT_SAVE_AND_SEND_CAPABILITY,
  type ClientMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { MAX_CLIENT_FRAME_BYTES } from "@schlessera/brain-ui-sdk/schemas";
import { localExchangesForDraft, restorationOf } from "../stores/chat-state.js";
import type { BrainUiServices } from "../root.js";
import type { RestorationDriver } from "./restoration.js";

interface OutboundSocket {
  send(message: ClientMessage): boolean;
  readonly capabilities?: Readonly<Record<string, boolean>>;
}

/** The most bytes a combined send may take as one frame, its image frames counted without encoding them. */
function fits(message: Extract<ClientMessage, { type: "draft_save_and_send" }>): boolean {
  let images = 0;
  const attachments = message.message.attachments?.map((frame) => {
    images += frame.data.length;
    return { ...frame, data: "" };
  });
  const rest = { ...message, message: { ...message.message, attachments } };
  return images + new TextEncoder().encode(JSON.stringify(rest)).length <= MAX_CLIENT_FRAME_BYTES;
}

interface OutboundDeps {
  /** The current socket, or null while none is leased. */
  socket: () => OutboundSocket | null;
  /** The voice conversation that owns a session's history, if any. */
  historyOwnerFor: (sessionId: string) => string | undefined;
  /** Read a voice-owned session's dialogue instead of its transcript. */
  loadDialogue: (sessionId: string) => void;
  /** Asks for a page (#6706), or for the whole history past what is held here (#6277). */
  resumeHistory?: (msg: Extract<ClientMessage, { type: "session_resume" }>) => boolean;
  restoration: Pick<RestorationDriver, "resume">;
}

/**
 * Every client frame leaves through here, in a fixed order of refusals and
 * rewrites: a locked account, no socket, a socket not connected, then a
 * selected session still restoring. Only then is a frame rerouted (voice
 * history owners), deduplicated (one restore request per socket) or extended
 * (a new conversation's local exchanges). Returns whether the frame left.
 */
export function createOutbound(
  root: Pick<BrainUiServices, "stores" | "authLock">,
  deps: OutboundDeps,
) {
  return function send(msg: ClientMessage): boolean {
    if (root.authLock.state.getState().phase !== "active") return false;
    // A combined send names its chat in the message it carries.
    const combined = msg.type === "draft_save_and_send" ? msg.message : null;
    const scope = (combined ?? msg) as { sessionId?: string; historyOwnerId?: string };
    const owner = scope.sessionId ? deps.historyOwnerFor(scope.sessionId) : undefined;
    const target = owner ? { ...scope, historyOwnerId: owner } : scope;
    const deletions = root.stores.deletions;
    if (
      deletions.fencedFrame(target) ||
      (msg.type !== "session_resume" &&
        msg.type !== "dialogue_read" &&
        deletions.validatingFrame(target))
    )
      return false;
    const socket = deps.socket();
    if (!socket) return false;
    if (
      (combined || msg.type === "chat_message") &&
      root.stores.connection.getState().awaitingFirstFrame
    )
      return false;
    if (root.stores.connection.getState().wsStatus !== "connected") return false;
    // Nothing goes into a selected session whose history the reader has not
    // seen (#1328), whichever surface sends it.
    const into =
      msg.type === "chat_message" || msg.type === "local_exchange" || msg.type === "retry_turn"
        ? msg.sessionId
        : combined?.sessionId;
    if (into && restorationOf(root.stores.chat.getState())?.sessionId === into) return false;
    // One Send in one frame (#6281), or nothing sent: the caller then saves and sends in two steps.
    if (msg.type === "draft_save_and_send") {
      if (socket.capabilities?.[DRAFT_SAVE_AND_SEND_CAPABILITY] !== true) return false;
      if (msg.message.sessionId && deps.historyOwnerFor(msg.message.sessionId)) return false;
      const exchanges = msg.message.sessionId
        ? []
        : localExchangesForDraft(root.stores.chat.getState());
      const whole = exchanges.length
        ? { ...msg, message: { ...msg.message, localExchanges: exchanges } }
        : msg;
      if (!fits(whole) || !socket.send(whole)) return false;
      const chat = root.stores.chat.getState();
      for (const exchange of exchanges) chat.markLocalExchange(exchange.id, "pending");
      return true;
    }
    if (msg.type === "chat_message" && msg.sessionId && deps.historyOwnerFor(msg.sessionId))
      msg = { ...msg, historyOwnerId: deps.historyOwnerFor(msg.sessionId), sessionId: undefined };
    if (msg.type === "session_resume" && deps.historyOwnerFor(msg.sessionId)) {
      deps.loadDialogue(msg.sessionId);
      return true;
    }
    if (msg.type === "session_resume")
      return deps.restoration.resume(
        msg,
        deps.resumeHistory ?? ((message) => socket.send(message)),
      );
    // A message that starts a conversation takes the draft's local exchanges
    // with it (#582), whichever surface sent it, so /stats run before the
    // first message becomes part of the session that message creates.
    if (msg.type === "chat_message" && !msg.sessionId && !msg.historyOwnerId) {
      const chat = root.stores.chat.getState();
      const exchanges = localExchangesForDraft(chat);
      if (exchanges.length > 0) {
        const sent = socket.send({ ...msg, localExchanges: exchanges });
        if (sent) for (const exchange of exchanges) chat.markLocalExchange(exchange.id, "pending");
        return sent;
      }
    }
    return socket.send(msg);
  };
}

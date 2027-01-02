import type {
  ConsumerServerMessage,
  InboxView,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { ChatKey, SessionChat } from "../../stores/chat-store.js";
import type { ChatState } from "../../stores/chat-state.js";
import type { BrainStores } from "../../stores/create-stores.js";
import type { FollowUpEdits } from "../../ws-client/follow-up-edits.js";

/**
 * The frames the map routes: what the SDK client hands its consumer. `pong`
 * is not one; the client consumes it for liveness (#3389).
 */
export type ServerMessageType = ConsumerServerMessage["type"];

/**
 * The voice conversation client's own frames (#3389). Their map entries hand
 * them to the conversation client; nothing in the chat demux reads them.
 */
type ConversationFrameType =
  | "dialogue_history"
  | "tool_resolution"
  | "conversation_opened"
  | "conversation_closed"
  | "conversation_event"
  | "conversation_work"
  | "conversation_output"
  | "conversation_permission";
export type ConversationFrame = Extract<ConsumerServerMessage, { type: ConversationFrameType }>;

export interface DispatchContext {
  state: ChatState;
  stores: BrainStores;
  frameSessionId: string | undefined;
  /** The host-minted turn the frame belongs to, when scoped (rev 2+). */
  frameTurnId: string | undefined;
  /** The turn the host has named as running here on this connection. */
  runningTurn: string | undefined;
  key: ChatKey;
  buffer: () => SessionChat | null | undefined;
  enqueueDelta: (key: ChatKey, kind: "text" | "thinking", text: string, turnId?: string) => void;
  ensureActivitySubscription: (sessionId: string | null | undefined) => void;
  /**
   * (Re-)subscribe one durable view. A repeat brings it up to date, and
   * `fresh` asks for a whole snapshot whatever is held.
   */
  subscribeInbox: (view: InboxView, fresh?: boolean) => void;
  requestBrowserLocation: (msg: Extract<ServerMessage, { type: "location_request" }>) => void;
  /** A turn of the session ended. `cancelled` is that turn, if the host says it cancelled it. */
  resyncIfNeeded: (sessionId: string | null, cancelled?: string) => void;
  /**
   * An idle status for the selected session (or the host's unscoped
   * greeting): its history, if still unconfirmed, is asked for again (#1328).
   */
  restoreIfNeeded: (frameSessionId: string | null) => void;
  markHistoryReplaced: (key: ChatKey) => void;
  /** The host owes this session another history after the one it has just sent. */
  readsAgain: (sessionId: string) => boolean;
  /** A failed turn's retry was received, refused or is unknown. */
  retryReceipt: (msg: Extract<ServerMessage, { type: "retry_receipt" }>) => void;
  /** The host's receipt for a queued answer (D52 §2). */
  answerReceipt: (msg: Extract<ServerMessage, { type: "ask_answer_receipt" }>) => void;
  /** What the save of a combined send came to (#6281). */
  draftSaved: (msg: Extract<ServerMessage, { type: "draft_save_receipt" }>) => void;
  /** A session's pending follow-ups, as the host holds them (#1002). */
  queueReport: (msg: Extract<ServerMessage, { type: "session_queue" }>) => void;
  /** The host's answers to an open edit of one (#6571). */
  followUpEdits: Pick<FollowUpEdits, "textArrived" | "refused" | "limited">;
  /** The voice conversation client, for the frames it owns (#3389). */
  conversation: (msg: ConversationFrame) => void;
}

export type ServerMessageHandlerMap<T extends ServerMessageType> = {
  [K in T]: (msg: Extract<ConsumerServerMessage, { type: K }>, context: DispatchContext) => void;
};

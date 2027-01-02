import type {
  ClientMessage,
  FollowUpPosition,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseAskAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { StartedFollowUp } from "../stores/follow-up-state.js";
import type { BrainUiServices } from "../root.js";
import { sentBelow } from "../lib/send-order.js";
import type { ChatMessage } from "../stores/chat-state.js";
import type { DraftClient } from "../lib/draft-client.js";
import { createFollowUpEdits } from "./follow-up-edits.js";
import type { ReconnectHealing } from "./reconnect.js";

type SessionQueue = Extract<ServerMessage, { type: "session_queue" }>;

/** Pending follow-ups (#1002): where a queued message enters the transcript. */
export function createFollowUpPlacement(
  root: Pick<BrainUiServices, "stores">,
  deps: {
    send: (message: ClientMessage) => boolean;
    /** The host on the other end of the open connection takes changes to a follow-up (#6568). */
    changeable: () => boolean;
    drafts: () => Pick<DraftClient, "queued">;
    healing: Pick<ReconnectHealing, "refreshAfterTurn" | "refreshFollowUpHistory">;
  },
) {
  // A new connection has offered nothing until its host has said hello.
  const change = (message: ClientMessage) => deps.changeable() && deps.send(message);
  const edits = createFollowUpEdits(root, change);

  /**
   * A follow-up the agent has just received enters the transcript once, as
   * the user message of its turn, where it entered the conversation (#1002).
   * A session this client holds no buffer for heals from history when opened;
   * a message already drawn (by a history replay) is not drawn again.
   */
  function place(started: StartedFollowUp, below?: readonly ChatMessage[], failed = false): void {
    const chat = root.stores.chat.getState();
    const buffer = chat.buffers[started.sessionId];
    if (!buffer) return;
    if (
      started.requestId &&
      buffer.messages.some(
        (message) => message.role === "user" && message.requestId === started.requestId,
      )
    )
      return;
    // Or by one that could not tell whose it was.
    if (
      started.requestId &&
      started.mine &&
      chat.claimUserMessage(started.sessionId, {
        requestId: started.requestId,
        text: started.text,
        below,
        turnId: started.turnId,
        failed,
        shown: {
          ...(started.attachments?.length ? { attachments: started.attachments } : {}),
          ...(started.files?.length ? { files: started.files } : {}),
          ...(started.attachmentFiles?.length ? { attachmentFiles: started.attachmentFiles } : {}),
        },
      })
    )
      return;
    if (buffer.isStreaming) chat.finishAssistantMessage(started.sessionId);
    // A late answer queued behind a turn: its receipt already drew it; the
    // message the turn took replaces that one where the turn starts.
    if (started.source === "ask_answer") {
      const answer = parseAskAnswerMessage(started.text);
      if (answer) chat.withdrawAskAnswerMessage(started.sessionId, answer.requestId);
    }
    chat.addUserMessage(
      started.sessionId,
      started.text,
      started.source,
      started.attachments,
      started.requestId
        ? {
            requestId: started.requestId,
            ...(started.thinkingLevel !== undefined
              ? { thinkingLevel: started.thinkingLevel }
              : {}),
          }
        : undefined,
      started.files,
      started.attachmentFiles,
    );
    if (!started.attachments?.length && started.attachmentCount)
      chat.noteAttachmentCount(started.sessionId, started.attachmentCount);
    chat.startAssistantMessage(started.sessionId, started.turnId, started.requestId);
    // Another client's message: the report counts its files but cannot carry
    // what they are, and may carry only the head of a long text. History has
    // both, so this session's is read again once this turn ends.
    const known = Boolean(started.files?.length || started.attachmentFiles?.length);
    if ((started.fileCount && !known) || started.textTruncated)
      deps.healing.refreshAfterTurn(started.sessionId);
  }

  /**
   * A message this client drew in the chat as an ordinary send, but that the
   * host queued instead (#1002): it went out between a turn's `result` and
   * the host handing over its next queued turn, while the transcript had
   * stopped streaming. The host's report is the proof it is waiting, so it
   * leaves the transcript, with the empty reply opened for it, and becomes a
   * pending follow-up that enters the chat when its turn starts.
   */
  function adoptQueued(report: SessionQueue): void {
    const chat = root.stores.chat.getState();
    const buffer = chat.buffers[report.sessionId];
    const queued = new Set(
      report.followUps.map((entry) => entry.requestId).filter((id): id is string => Boolean(id)),
    );
    if (!buffer || queued.size === 0) return;
    const drawn = buffer.messages.filter(
      (m) => m.role === "user" && m.requestId && queued.has(m.requestId),
    );
    if (drawn.length === 0) return;
    chat.withdrawQueued(report.sessionId, queued);
    for (const m of drawn) {
      root.stores.followUp.getState().addLocal(report.sessionId, {
        requestId: m.requestId!,
        text: m.content,
        source: m.source ?? "typed",
        ...(m.attachments?.length ? { attachments: m.attachments } : {}),
        ...(m.files?.length ? { files: m.files } : {}),
        ...(m.attachmentFiles?.length ? { attachmentFiles: m.attachmentFiles } : {}),
        ...(m.thinkingLevel !== undefined ? { thinkingLevel: m.thinkingLevel } : {}),
        queuedAt: m.timestamp,
      });
    }
  }

  /** The host's report of a session's queue: the `session_queue` frame's whole effect. */
  function queueReport(msg: SessionQueue): void {
    // Requests the host holds were accepted, a held send among them (#951).
    deps.drafts().queued(msg);
    adoptQueued(msg);
    const asked = msg.started?.requestId;
    const below = asked ? sentBelow(root.stores, asked) : undefined;
    const started = root.stores.followUp.getState().applyReport(msg);
    edits.reported(msg.sessionId);
    if (started) place(started, below);
    // The queue emptied with no turn running, as when its last entry is
    // dropped: a history refresh deferred until now has no turn end to wait for.
    else if (
      msg.followUps.length === 0 &&
      !root.stores.chat.getState().buffers[msg.sessionId]?.isStreaming
    )
      deps.healing.refreshFollowUpHistory(msg.sessionId);
  }

  /**
   * Ask the host to delete a follow-up the agent has not received (#6568).
   * `label` is what the reader sees it called, for the words of a refusal.
   */
  function withdraw(sessionId: string, followUpId: string, label: string): void {
    const followUp = root.stores.followUp.getState();
    if (!followUp.beginRemoval(sessionId, followUpId, label)) return;
    if (!change({ type: "follow_up_withdraw", sessionId, followUpId }))
      followUp.refuseRemoval(followUpId, "The app is not connected.");
  }

  /** Ask the host to run a follow-up at another place in the queue (#6569). */
  function move(sessionId: string, followUpId: string, to: FollowUpPosition, label: string): void {
    const followUp = root.stores.followUp.getState();
    const moveId = followUp.beginMove(sessionId, followUpId, to, label);
    if (!moveId) return;
    if (!change({ type: "follow_up_move", sessionId, followUpId, moveId, to }))
      followUp.refuseMove(sessionId, moveId, "The app is not connected.");
  }

  return { place, adoptQueued, queueReport, withdraw, move, edits };
}

export type FollowUpPlacement = ReturnType<typeof createFollowUpPlacement>;

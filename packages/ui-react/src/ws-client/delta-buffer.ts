import type { ChatKey } from "../stores/chat-state.js";
import type { BrainUiServices } from "../root.js";

type DeltaArgs =
  | [kind: "text" | "thinking", text: string, turnId?: string]
  | [kind: "tool", text: string, toolUseId: string, turnId?: string];

export interface DeltaBuffer {
  /** Queue a delta for the next frame; consecutive deltas of one kind, call and turn merge. */
  enqueue(key: ChatKey, ...args: DeltaArgs): void;
  /** Apply every buffered delta, in arrival order, and clear the buffer. */
  flush(): void;
  discard(key: string): void;
}

type PendingDelta = { kind: DeltaArgs[0]; text: string; toolUseId?: string; turnId?: string };

/**
 * Text, thinking and tool-input deltas waiting to be applied, per buffer.
 *
 * A model streams tokens far faster than the display refreshes, and each socket
 * frame arrives in its own macrotask, so React cannot batch them: one token was
 * one store write, one render and one markdown re-parse of the growing message.
 * Coalescing a frame's worth of tokens into a single write costs nothing
 * visually — the screen could not have shown the intermediate states anyway.
 *
 * Consecutive same-kind chunks merge, so a burst of text becomes ONE appendText
 * rather than one per token. Kind, turn or call changes start a new chunk, which keeps
 * interleaved thinking and text in their true chronological order.
 */
export function createDeltaBuffer(chat: BrainUiServices["stores"]["chat"]): DeltaBuffer {
  const pending = new Map<ChatKey, PendingDelta[]>();
  let flushScheduled = false;
  let frameId: number | undefined;

  function flush(): void {
    if (frameId !== undefined && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(frameId);
    frameId = undefined;
    flushScheduled = false;
    if (pending.size === 0) return;
    const batches = [...pending.entries()];
    pending.clear();
    const state = chat.getState();
    for (const [key, chunks] of batches) {
      for (const chunk of chunks) {
        if (chunk.kind === "text") state.appendText(key, chunk.text, chunk.turnId);
        else if (chunk.kind === "tool")
          state.appendToolInput(key, chunk.text, chunk.toolUseId, chunk.turnId);
        else state.appendThinking(key, chunk.text, chunk.turnId);
      }
    }
  }

  function enqueue(key: ChatKey, ...args: DeltaArgs): void {
    const [kind, text] = args;
    const toolUseId = args[0] === "tool" ? args[2] : undefined;
    const turnId = args[0] === "tool" ? args[3] : args[2];
    // Two flat calls can stream at the same time. Never route an unscoped
    // wire chunk to whichever call happened to start most recently.
    if (kind === "tool" && typeof toolUseId !== "string") return;
    const chunks = pending.get(key);
    if (!chunks) {
      pending.set(key, [{ kind, text, toolUseId, turnId }]);
    } else {
      const last = chunks[chunks.length - 1];
      if (last.kind === kind && last.toolUseId === toolUseId && last.turnId === turnId)
        last.text += text;
      else chunks.push({ kind, text, toolUseId, turnId });
    }
    // Outside a browser (unit tests, SSR) there is no frame to wait for, so apply
    // straight away and keep the handler's behaviour synchronous.
    if (typeof requestAnimationFrame !== "function") {
      flush();
      return;
    }
    if (!flushScheduled) {
      flushScheduled = true;
      frameId = requestAnimationFrame(flush);
    }
  }

  return { enqueue, flush, discard: (key) => pending.delete(key) };
}

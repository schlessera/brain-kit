import { ASK_DEFERRED_GUARD_REASON } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AskOptions } from "@schlessera/brain-ui-sdk/server";

/**
 * A deferred question ends its turn on pi as on Claude (#5691, ruled O2 on
 * 2026-12-17). The deferred result tells the model to end its turn. Once an
 * ask of this turn deferred, every tool call outside the assistant message
 * that asked is refused before it runs, with the fixed reason, and marked to
 * terminate: a batch whose calls are all refused that way ends pi's agent
 * loop, so the refusal is also the backstop. A sibling in the message that
 * asked still runs, whether pi admits it before or after the ask returns.
 *
 * The host observes each completed assistant message, in-process and from a
 * native worker alike, so the batch is known by its tool call ids rather than
 * by timing.
 *
 * A message the owner sent before the model asked reaches the model after
 * the deferral: pi delivers a follow-up once the model would stop (#6498).
 * The model then replies to that message, so a user message delivered after
 * a deferral stands the refusal down. The question still awaits its answer;
 * a later deferral in the turn refuses again.
 */
export interface PiAskDeferral {
  /** How the turn's asks may be answered: deferrable. */
  readonly options: AskOptions;
  /** A completed assistant message and the tool calls it made. */
  noteAssistant(toolCallIds: readonly string[]): void;
  /** A user message reached the model in this turn. */
  noteUserMessage(): void;
  /** The ask with this tool call id returned the deferred result. */
  deferred(toolCallId: string): void;
  /** The refusal for a call outside the batch that deferred, if any. */
  refusal(toolCallId: string): { block: true; terminate: true; reason: string } | undefined;
}

export function createPiAskDeferral(): PiAskDeferral {
  /** Each completed assistant message's tool calls, by call id. */
  const batches = new Map<string, ReadonlySet<string>>();
  /** The batch an ask of this turn deferred in. */
  let deferredBatch: ReadonlySet<string> | undefined;
  return {
    options: { deferrable: true },
    noteAssistant(toolCallIds) {
      const batch = new Set(toolCallIds);
      for (const id of batch) batches.set(id, batch);
    },
    noteUserMessage() {
      deferredBatch = undefined;
    },
    deferred(toolCallId) {
      deferredBatch ??= batches.get(toolCallId) ?? new Set([toolCallId]);
    },
    refusal(toolCallId) {
      return deferredBatch && !deferredBatch.has(toolCallId)
        ? { block: true, terminate: true, reason: ASK_DEFERRED_GUARD_REASON }
        : undefined;
    },
  };
}

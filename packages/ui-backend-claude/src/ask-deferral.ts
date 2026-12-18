import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import {
  ASK_DEFERRED_GUARD_REASON,
  ASK_DEFERRED_STOP_REASON,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { AskDeferredResult, AskOptions } from "@schlessera/brain-ui-sdk/server";

/**
 * A deferred question ends its turn (#5691, ruled O2 on 2026-12-17).
 *
 * The deferred result tells the model to end its turn, and on the clean path
 * it does: the session ends on the model's own reply, so a resume with the
 * answer leaves no synthetic `No response requested.` in the transcript. The
 * host guards and backstops it. Once an ask of this turn deferred, every
 * later tool call is denied before it runs with a fixed reason, and a tool
 * batch after the one that deferred ends the turn (`PostToolBatch`
 * `continue: false`). Only that backstop path may leave the runtime's notice.
 *
 * The batch that deferred finishes: a sibling call in the same assistant
 * message still runs, whether the runtime starts it before or after the ask
 * returns. Batches are sequential, so every `PreToolUse` between the deferral
 * and that batch's `PostToolBatch` is a sibling.
 *
 * A subagent's ask never defers: its Task call would be left without a
 * result. Hook input carries `agent_id` only inside a subagent, so only an ask
 * whose own main-thread `PreToolUse` was seen may defer, and a subagent's
 * calls are neither guarded nor counted as a batch of the main turn.
 *
 * A message the owner sent before the model asked, which the model has not
 * read yet, arrives after the deferral: Claude Code hands it over beside the
 * next tool result, the deferred one (#6498). The model then replies to that
 * message, so such a deferral arms neither the guard nor the backstop. The
 * question still awaits its answer; a later deferral in the turn arms them.
 */
export interface AskDeferral {
  /** Run one ask through the bridge with its deferrability, and note a deferral. */
  ask<T>(
    requestId: string,
    call: (options: AskOptions) => Promise<T | AskDeferredResult>,
  ): Promise<T | AskDeferredResult>;
  /** The guard (`PreToolUse`) and the backstop (`PostToolBatch`). */
  readonly hooks: { preToolUse: HookCallback; postToolBatch: HookCallback };
}

export function createAskDeferral(
  /** A follow-up was sent that no turn has taken in yet (`TurnInput.undelivered`). */
  followUpUndelivered: () => boolean = () => false,
): AskDeferral {
  /**
   * The main thread's calls, by the runtime's own tool_use id. Only an ask
   * found here may defer: a subagent's ask is not, and neither is one whose
   * request id the runtime did not supply (`askRequestId` then mints one), so
   * the batch it ran in could not be known.
   */
  const mainCalls = new Set<string>();
  /** Asks of this turn that deferred. */
  const deferred = new Set<string>();
  /** `open` while the batch that deferred runs; `closed` once it finished. */
  let phase: "none" | "open" | "closed" = "none";
  return {
    async ask(requestId, call) {
      const result = await call({ deferrable: mainCalls.has(requestId) });
      if (
        result &&
        typeof result === "object" &&
        "deferred" in result &&
        result.deferred &&
        !followUpUndelivered()
      ) {
        deferred.add(requestId);
        if (phase === "none") phase = "open";
      }
      return result;
    },
    hooks: {
      preToolUse: async (input) => {
        if (input.hook_event_name !== "PreToolUse") return { continue: true };
        if (input.agent_id !== undefined) return { continue: true };
        mainCalls.add(input.tool_use_id);
        if (phase !== "closed") return { continue: true };
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: ASK_DEFERRED_GUARD_REASON,
          },
        };
      },
      postToolBatch: async (input) => {
        if (input.hook_event_name !== "PostToolBatch" || input.agent_id !== undefined)
          return { continue: true };
        if (phase === "open" && input.tool_calls.some((call) => deferred.has(call.tool_use_id))) {
          phase = "closed";
          return { continue: true };
        }
        if (phase === "closed") return { continue: false, stopReason: ASK_DEFERRED_STOP_REASON };
        return { continue: true };
      },
    },
  };
}

/**
 * Install the backstop on a turn's SDK options. The guard runs among the
 * permission wiring's own `PreToolUse` hooks (`askDeferralGuard`), so its
 * deny discharges the call like every other deny of this backend.
 */
export function addAskDeferralBackstop(sdkOptions: Options, deferral: AskDeferral): void {
  sdkOptions.hooks = {
    ...sdkOptions.hooks,
    PostToolBatch: [
      ...(sdkOptions.hooks?.PostToolBatch ?? []),
      { hooks: [deferral.hooks.postToolBatch] },
    ],
  };
}

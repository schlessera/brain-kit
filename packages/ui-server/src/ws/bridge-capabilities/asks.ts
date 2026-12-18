import type {
  AskDeferredResult,
  AskOptions,
  AskUserFormResult,
  AskUserListResult,
  AskUserRankResult,
  AskUserResult,
} from "@schlessera/brain-ui-sdk/server";
import { askUserFormSpec } from "@schlessera/brain-ui-sdk/internal/client";
import { withTurnScope } from "../frames.js";
import type { BridgeContext, BridgeSlice } from "./context.js";

/** The time a deferring turn keeps for the model's closing reply before its hard limit (#5691). */
const ASK_DEFERRAL_HEADROOM_MS = 30_000;

/**
 * The four ask-user kinds. They share one request-id space: a single
 * `ask_user_cancel` dismisses any of them, so an id pending as one kind must
 * not open as another.
 *
 * A deferrable ask waits up to the host's grace window for its answer (#5691).
 * An answer in that time settles it as before. Otherwise it resolves with the
 * deferred result, the question moves to the coordinator's awaiting
 * questions, and its answer starts the chat's next turn. A voice or other
 * host-work turn, a subagent's ask (the backend says so) and a turn not yet
 * bound to a chat keep today's blocking ask.
 */
export function createAsks(
  ctx: BridgeContext,
): BridgeSlice<"askUser" | "askUserList" | "askUserRank" | "askUserFormLimits" | "askUserForm"> {
  const { host, turn, turnId, principalId } = ctx;
  const { coordinator } = host;

  /** A notification failure is logged; it never touches the deferral itself. */
  const notifyQuestionWaiting = (sessionId: string) => {
    const failed = (error: unknown) =>
      host.log.emit({
        severityText: "WARN",
        body: "question notification failed",
        attributes: { error: error instanceof Error ? error.message : String(error) },
      });
    try {
      const raised = host.activity?.questionWaiting?.({ sessionId, turnId });
      if (raised instanceof Promise) raised.catch(failed);
    } catch (error) {
      failed(error);
    }
  };

  /** Once the ask has opened: a later ask in the chat ends its earlier awaiting questions. */
  const opened = () => {
    if (turn.sessionId !== null) coordinator.endAwaitingAsks(turn.sessionId, turnId);
    host.sendToTurnAudience(
      principalId,
      withTurnScope(
        { type: "status", status: "tool_executing", detail: "Waiting for your input" },
        turn,
        turnId,
      ),
    );
  };

  /**
   * Arm the grace window of one opened ask. Returns the settlers to hand the
   * coordinator, which disarm the window when the ask settles first.
   */
  const deferral = <T>(
    requestId: string,
    options: AskOptions | undefined,
    resolve: (value: T | AskDeferredResult) => void,
    reject: (error: Error) => void,
  ): { resolve: (value: T) => void; reject: (error: Error) => void; arm: () => void } => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const disarm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    return {
      resolve: (value) => {
        disarm();
        resolve(value);
      },
      reject: (error) => {
        disarm();
        reject(error);
      },
      arm: () => {
        if (options?.deferrable !== true || ctx.work) return;
        if (!Number.isFinite(host.askGraceMs)) return;
        // Never past the turn's own limit: the window ends early enough for
        // the model's closing reply, so an unanswered question defers rather
        // than ending in a timeout (#5691).
        const remaining = turn.deadlineAt === undefined ? Infinity : turn.deadlineAt - Date.now();
        const headroom = Math.min(ASK_DEFERRAL_HEADROOM_MS, host.turnTimeoutMs / 4);
        const window = Math.max(0, Math.min(host.askGraceMs, remaining - headroom));
        // From now on this turn may end refusing every tool: no message joins
        // it natively, even while the question is still in its window.
        turn.deferredTurnId = turnId;
        timer = setTimeout(() => {
          timer = undefined;
          const pending = coordinator.pendingAsk(requestId);
          if (!pending || pending.entry.turn !== turn || pending.entry.turnId !== turnId) return;
          if (turn.turnId !== turnId || !coordinator.deferAsk(pending)) return;
          resolve({ deferred: true });
          // The owner is told a question waits, not that the turn completed
          // (#6495). Every ask this turn deferred shares the one notification.
          if (turn.sessionId !== null) notifyQuestionWaiting(turn.sessionId);
        }, window);
      },
    };
  };

  return {
    askUser: (requestId, questions, options) => {
      return new Promise<AskUserResult | AskDeferredResult>((resolve, reject) => {
        const drained = coordinator.refuseDrainedAsk({ turn, turnId, requestId });
        if (drained !== undefined) return reject(new Error(drained));
        const settle = deferral<AskUserResult>(requestId, options, resolve, reject);
        if (
          !coordinator.openAsk("ask_user", {
            turn,
            turnId,
            requestId,
            questions,
            resolve: settle.resolve,
            reject: settle.reject,
          })
        ) {
          reject(new Error("Duplicate ask-user request id"));
          return;
        }
        host.sendToTurnAudience(
          principalId,
          withTurnScope({ type: "ask_user_request", requestId, questions }, turn, turnId),
        );
        opened();
        settle.arm();
      });
    },
    askUserList: (requestId, request, options) => {
      return new Promise<AskUserListResult | AskDeferredResult>((resolve, reject) => {
        const drained = coordinator.refuseDrainedAsk({ turn, turnId, requestId });
        if (drained !== undefined) return reject(new Error(drained));
        const settle = deferral<AskUserListResult>(requestId, options, resolve, reject);
        // One id space across all ask kinds: a single `ask_user_cancel`
        // dismisses any of them, so an id pending as one must not open as the other.
        if (
          !coordinator.openAsk("ask_user_list", {
            turn,
            turnId,
            requestId,
            request,
            resolve: settle.resolve,
            reject: settle.reject,
          })
        ) {
          reject(new Error("Duplicate ask-user request id"));
          return;
        }
        host.sendToTurnAudience(
          principalId,
          withTurnScope({ type: "ask_user_list_request", requestId, ...request }, turn, turnId),
        );
        opened();
        settle.arm();
      });
    },
    askUserRank: (requestId, request, options) => {
      // Cancellation shares one id space across all four ask kinds.
      if (coordinator.pendingAsk(requestId)) {
        return Promise.reject(new Error("Duplicate ask-user request id"));
      }
      return new Promise<AskUserRankResult | AskDeferredResult>((resolve, reject) => {
        const drained = coordinator.refuseDrainedAsk({ turn, turnId, requestId });
        if (drained !== undefined) return reject(new Error(drained));
        const settle = deferral<AskUserRankResult>(requestId, options, resolve, reject);
        coordinator.openAsk("ask_user_rank", {
          turn,
          turnId,
          requestId,
          request,
          resolve: settle.resolve,
          reject: settle.reject,
        });
        host.sendToTurnAudience(
          principalId,
          withTurnScope({ type: "ask_user_rank_request", requestId, ...request }, turn, turnId),
        );
        opened();
        settle.arm();
      });
    },
    askUserFormLimits: host.askUserFormLimits,
    askUserForm: (requestId, request, options) => {
      const validated = askUserFormSpec(request, host.askUserFormLimits);
      if (coordinator.pendingAsk(requestId)) {
        return Promise.reject(new Error("Duplicate ask-user request id"));
      }
      return new Promise<AskUserFormResult | AskDeferredResult>((resolve, reject) => {
        const drained = coordinator.refuseDrainedAsk({ turn, turnId, requestId });
        if (drained !== undefined) return reject(new Error(drained));
        const settle = deferral<AskUserFormResult>(requestId, options, resolve, reject);
        coordinator.openAsk("ask_user_form", {
          turn,
          turnId,
          requestId,
          request: validated,
          resolve: settle.resolve,
          reject: settle.reject,
        });
        host.sendToTurnAudience(
          principalId,
          withTurnScope({ type: "ask_user_form_request", requestId, ...validated }, turn, turnId),
        );
        opened();
        settle.arm();
      });
    },
  };
}

import { piToolAvailabilityRefusal } from "./permission-gate.js";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { BackendBusyError } from "@schlessera/brain-ui-sdk/server";

import {
  INTERACTIVE_SESSION_CAPS,
  capsOf,
  type BackendLogFn,
  type PiSessionLike,
  type SessionEnv,
} from "./backend-options.js";
import type { SessionRuntime } from "./session-runtime.js";
import type { TurnContext } from "./turn-context.js";

const BACKEND_ID = "pi";

/** Only running interactive turns appear in the session map. */
interface SessionEntry {
  /** One attempt, disposed at completion and never retained for resume/follow-up. */
  ephemeral?: boolean;
  session: PiSessionLike;
  turnContext: TurnContext;
}

export interface SessionPool {
  sessions: Map<string, SessionEntry>;
  acquire(req: StartTurnRequest): Promise<{ entry: SessionEntry; isNew: boolean }>;
  finish(entry: SessionEntry): void;
}

export function createSessionPool(runtime: SessionRuntime, log?: BackendLogFn): SessionPool {
  const sessions = new Map<string, SessionEntry>();

  async function acquire(req: StartTurnRequest): Promise<{ entry: SessionEntry; isNew: boolean }> {
    req.signal.throwIfAborted();
    const currentTurn: TurnContext = {
      bridge: req.bridge,
      signal: req.signal,
      posture: req.posture,
      autonomous: req.autonomous,
      enforceAllowedTools: req.enforceAllowedTools === true,
      noGrantSurface: req.noGrantSurface === true,
    };
    const available = (name: string) => piToolAvailabilityRefusal(currentTurn, name) === undefined;
    const env: SessionEnv = {
      startupTiming: req.startupTiming,
      workerSignal: req.signal,
      cleanupActivity: req.bridge.activity,
      sessionBudgetLimits: req.sessionBudgetLimits,
      budgetContext: req.budgetContext,
      ...(req.sendTime && !req.autonomous ? { sendTime: req.sendTime } : {}),
      ...(req.workerStartupView ? { workerStartupView: req.workerStartupView } : {}),
      ...(req.workerStarted ? { workerStarted: req.workerStarted } : {}),
      ...(req.toolExecution ? { toolExecution: req.toolExecution } : {}),
      ...(req.inferenceRelayOrigin && !req.autonomous
        ? { inferenceRelayOrigin: req.inferenceRelayOrigin }
        : {}),
      ...(req.workerSandbox ? { workerSandbox: req.workerSandbox } : {}),
      ...(req.workerProviderMasks ? { workerProviderMasks: req.workerProviderMasks } : {}),
      ...(req.workerDataTree ? { workerDataTree: req.workerDataTree } : {}),
      ...(req.workerLock ? { workerLock: req.workerLock } : {}),
      ...(req.autonomous ? { autonomous: req.autonomous } : {}),
      ...(req.client ? { client: req.client } : {}),
      ...(req.configuredCapabilities && !req.autonomous
        ? { configuredCapabilities: req.configuredCapabilities }
        : {}),
      // An autonomous roster never lists compute (#3108), Apify (#3162), attachment reads (#3154), the web tools (#3685), GitHub (#3797), Gmail (#4207) or schedules (#916).
      caps: req.autonomous
        ? {
            ...capsOf(req.bridge),
            policyChange: false,
            turnTemp: false,
            compute: false,
            apify: false,
            attachments: false,
            web: false,
            github: false,
            google: false,
            schedules: false,
          }
        : { ...INTERACTIVE_SESSION_CAPS },
      currentSurface: req.autonomous
        ? undefined
        : {
            posture: req.posture ?? "default",
            noGrantSurface: req.noGrantSurface === true,
            inbox: {
              list: available("inbox_list"),
              get: available("inbox_get"),
              add: available("inbox_add"),
              resolveAction: available("resolve_action"),
              completeShare: available("complete_share"),
            },
          },
      currentCaps: req.autonomous
        ? undefined
        : {
            askUser: available("ask_user"),
            askUserList: available("ask_user_list"),
            askUserRank: available("ask_user_rank"),
            askUserForm: available("ask_user_form"),
            location: available("get_current_location"),
            activity: available("query_activity"),
            inbox: available("inbox_list"),
            mask: available("request_image_mask"),
            markup: available("request_image_markup"),
            policyChange: available("propose_policy_change"),
            turnTemp: true,
            reference: available("reference_source"),
            compute: available("brain_compute_run"),
            apify: available("brain_apify_discover"),
            attachments: available("read_attachment"),
            web: available("web_search"),
            github: available("brain_github_issue_read"),
            google: available("brain_google_gmail_search"),
            schedules: available("list_scheduled_tasks"),
          },
      ...(req.turnBudgetMs ? { turnBudgetMs: req.turnBudgetMs } : {}),
    };
    if (req.sessionId) {
      if (sessions.has(req.sessionId)) throw new BackendBusyError(BACKEND_ID, req.sessionId);
      const entry = await runtime.openSession(req.sessionId, env);
      if (req.signal.aborted) await cancelAcquiredSession(entry.session, req.signal);
      // A concurrent turn for the same id may have registered it while we opened.
      if (sessions.has(req.sessionId)) {
        await releaseLosingSession(entry.session, req.sessionId);
        throw new BackendBusyError(BACKEND_ID, req.sessionId);
      }
      sessions.set(entry.session.sessionId, entry);
      return { entry, isNew: false };
    }

    const entry = await runtime.newSession(req.profileId, env);
    if (req.signal.aborted) await cancelAcquiredSession(entry.session, req.signal);
    if (req.autonomous) return { entry: { ...entry, ephemeral: true }, isNew: true };
    if (sessions.has(entry.session.sessionId)) {
      disposeSession(entry.session);
      throw new BackendBusyError(BACKEND_ID, entry.session.sessionId);
    }
    sessions.set(entry.session.sessionId, entry);
    return { entry, isNew: true };
  }

  /**
   * The losing duplicate still owns its worker until the shared inactive abort
   * confirms or refuses exit, turn-temp close and stdio release (#3488). A
   * refusal is reported and cannot replace the race's outcome; the worker's
   * abort stays retryable.
   */
  async function releaseLosingSession(session: PiSessionLike, sessionId: string): Promise<void> {
    try {
      await session.abort();
    } catch (error) {
      try {
        log?.(
          "warn",
          `Pi duplicate-resume worker cleanup was not confirmed after it lost the session race: ${String(error)}`,
          { sessionId },
        );
      } catch {
        /* Reporting cannot replace the race's outcome. */
      }
    } finally {
      disposeSession(session);
    }
  }

  return {
    sessions,
    acquire,
    finish(entry) {
      if (!entry.ephemeral) sessions.delete(entry.session.sessionId);
      disposeSession(entry.session);
    },
  };
}

/** A late acquisition still owns its worker until abort confirms or refuses cleanup. */
async function cancelAcquiredSession(session: PiSessionLike, signal: AbortSignal): Promise<void> {
  try {
    await session.abort();
  } finally {
    disposeSession(session);
    // Cleanup refusal cannot replace the host's accepted cancellation.
    signal.throwIfAborted();
  }
}

function disposeSession(session: PiSessionLike): void {
  try {
    session.dispose();
  } catch {
    // Best effort.
  }
}

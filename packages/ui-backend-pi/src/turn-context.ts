/**
 * Per-turn plumbing shared between the backend and one session's curated tools.
 *
 * customTools are registered once when a pi AgentSession is created, but the
 * host hands a fresh BackendBridge (and AbortSignal) to every startTurn. Each
 * session owns its OWN TurnContext, and that session's tools read the current
 * turn's bridge/signal from this mutable holder, which the backend swaps around
 * the session's turn. Because the holder is per session (not shared across the
 * backend), two sessions' turns run concurrently without their tools fighting
 * over one bridge — a session is single-turn (BackendBusyError guards that),
 * but different sessions are independent.
 */

import type {
  AutonomousTurnOptions,
  BackendBridge,
  DeploymentCapability,
  KeyedLockAcquireOptions,
} from "@schlessera/brain-ui-sdk/server";

import type { TurnTempAccess } from "@schlessera/brain-ui-sdk/server";

export interface TurnContext {
  configurationRoot?: string;
  /** Host-selected maintenance admission, kept out of worker initialization. */
  maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  posture?: "voice";
  commandPolicy?: import("@schlessera/brain-host-runtime").WorkerCommandPolicy;
  bridge: BackendBridge | null;
  signal: AbortSignal | null;
  /**
   * The session's retained per-deployment capabilities (#6511), set once when
   * the session opens: a tool of any other one is not in its roster, and the
   * permission decision refuses it. Absent, none is refused on this ground.
   */
  capabilities?: readonly DeploymentCapability[];
  autonomous?: AutonomousTurnOptions;
  /** Running/queued mutation bodies must unwind before releasing the turn. */
  pendingMutations?: Set<Promise<unknown>>;
  /**
   * The current turn declared `enforceAllowedTools`: a tool outside the
   * allowlist is one the host must decide on its own merits, not one its
   * remembered "always allow" set may answer for. Per turn like the bridge,
   * because the posture belongs to the turn and the gate is registered once
   * per session.
   */
  enforceAllowedTools: boolean;
  /**
   * The current turn declared `noGrantSurface`: nothing can answer a card, so
   * the gate refuses the request here instead of parking it on a bridge whose
   * other end is empty. Per turn like the bridge, for the same reason.
   */
  noGrantSurface: boolean;
  /** The host's id for the current turn: names the directory linked turn-temp files are promoted into (#1655). */
  turnId?: string;
  /** The worker's turn temp as the `turn_temp` tool reaches it, server side (#1703). */
  turnTemp?: TurnTempAccess;
  /**
   * The relayed turn's admitted model, which the host web executor may use
   * for subscription and current-model search (#3688). Only a turn whose
   * inference runs on the host relay has one.
   */
  webModel?: import("@schlessera/brain-ui-sdk/tool-contracts").WebModelAccess;
  /**
   * The refusal the turn's host inference relay binds to one failure, given
   * its text, and spends (#5612 items 25 and 64), which that failure says why
   * from. Only a turn whose inference runs on the host relay has one.
   */
  relayRefusal?: import("./turn-failure.js").RelayRefusalClaim;
  /**
   * An interactive, non-voice turn's deferred-question state (#5691): its
   * asks may defer, and a deferral ends the turn. Absent: asks block as before.
   */
  askDeferral?: import("./ask-deferral.js").PiAskDeferral;
}

export function createTurnContext(): TurnContext {
  return {
    bridge: null,
    signal: null,
    enforceAllowedTools: false,
    noGrantSurface: false,
  };
}

/** The host derives shared-lock admission from its turn, never from worker-supplied options. */
export function toolLockAdmission(turn: TurnContext): KeyedLockAcquireOptions {
  return {
    signal: turn.signal ?? undefined,
    priority: turn.autonomous ? "autonomous" : "interactive",
    onYield: turn.autonomous?.onYield,
    yieldAfterMs: turn.autonomous?.yieldAfterMs,
    timeoutMs: 30_000,
  };
}

/**
 * What the host is doing with a turn, for the person waiting on it (#4311):
 * the typed `phase` on a `status` frame. These frames go from the host to its
 * clients only. Nothing here is written, and nothing reaches the provider.
 */
import type { TurnPhase } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { withSessionId, withTurnScope } from "../frames.js";
import type { WsHost } from "../host.js";
import type { RunningTurn } from "../turns.js";

/**
 * Say that a request was accepted. Its turn exists only once it is routed, so
 * the frame names the request and, when it has one, the session.
 */
export function announceAccepted(
  host: Pick<WsHost, "sendToTurnAudience">,
  request: {
    readonly principalId: string | null;
    readonly sessionId: string | undefined;
    readonly requestId: string | undefined;
  },
): void {
  // Without either there is nothing a client could match the frame to.
  if (!request.sessionId && !request.requestId) return;
  host.sendToTurnAudience(
    request.principalId,
    withSessionId(
      {
        type: "status",
        status: "thinking",
        phase: "preparing",
        ...(request.requestId ? { requestId: request.requestId } : {}),
      },
      request.sessionId ?? null,
    ),
  );
}

/** Say that the turn has entered `phase`. The caller sends each phase once, as it starts. */
export function announcePhase(
  host: Pick<WsHost, "sendToTurnAudience">,
  turn: RunningTurn,
  phase: TurnPhase,
): void {
  host.sendToTurnAudience(
    turn.principalId,
    withTurnScope(
      {
        type: "status",
        status: "thinking",
        phase,
        ...(turn.requestId ? { requestId: turn.requestId } : {}),
      },
      turn,
    ),
  );
}

/**
 * The turn's startup timing, which also says when its first model request
 * reaches the host's relay. A backend that reports no such request leaves the
 * phase unsaid: the host does not guess it.
 */
export function announcingModel(
  host: Pick<WsHost, "sendToTurnAudience">,
  turn: RunningTurn,
  timing: StartTurnRequest["startupTiming"],
): StartTurnRequest["startupTiming"] {
  if (!timing) return undefined;
  const { turnId } = turn;
  let announced = false;
  return {
    ...timing,
    received: () => {
      timing.received();
      if (announced || turn.turnId !== turnId) return;
      announced = true;
      announcePhase(host, turn, "model");
    },
  };
}

/**
 * The phases that follow a turn's own frames: `recording` while a tool
 * result's changes are observed, and `finishing` once the backend is done.
 */
export function createFramePhases(
  host: Pick<WsHost, "sendToTurnAudience">,
  turn: RunningTurn,
  ended: () => boolean,
) {
  const { turnId } = turn;
  let observations = 0;
  let finishing = false;
  const live = () => turn.turnId === turnId && !ended();
  return {
    /**
     * A tool result's changes are being recorded until `observed` settles.
     * One that is settled already recorded nothing, so nothing is said.
     */
    recording(observed: Promise<unknown>): void {
      let settled = false;
      let counted = false;
      const settle = () => {
        settled = true;
        if (!counted || --observations > 0 || !live() || finishing) return;
        // The next request waits for the record, so it is the model's again.
        announcePhase(host, turn, "model");
      };
      void observed.then(settle, () => {
        settled = true;
        // The failure stops the turn, and says why itself.
        if (counted) observations--;
      });
      queueMicrotask(() => {
        if (settled || !live()) return;
        counted = true;
        if (observations++ === 0) announcePhase(host, turn, "recording");
      });
    },
    /** The backend sent content: after its idle, that means it works again. */
    content(): void {
      finishing = false;
    },
    /** The backend's own idle: only the host's work is left. */
    finishing(): void {
      if (finishing || !live()) return;
      finishing = true;
      announcePhase(host, turn, "finishing");
    },
  };
}

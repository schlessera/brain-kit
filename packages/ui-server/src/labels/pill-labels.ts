/**
 * Where pill labels (#1004) are asked for and where they land.
 *
 * - A queued follow-up is labelled from its own text when it joins a queue.
 *   The label rides its `QueuedFollowUpView`, so the session's queue report
 *   is sent again once it arrives, and every later report (a reload, a
 *   reconnect) carries it without asking again. One whose text was edited is
 *   labelled again, from the new text (#6571).
 * - A session is labelled from its latest request when a turn starts, and
 *   the label is stored on its catalog row with a hash of that request, so
 *   the session list carries it across reloads and restarts. The same
 *   request is never labelled twice, and a follow-up that becomes its
 *   session's turn reuses the answer its pill already had.
 *
 * Neither path is awaited: the pill shows its fallback until then.
 */
import type { Labeller } from "./labeller.js";
import { labelSourceHash } from "./labeller.js";
import type { SessionCatalog } from "../ws/session-catalog.js";
import type { QueuedFollowUp, TurnCoordinator } from "../ws/turns.js";

export interface PillLabels {
  /** A follow-up just joined `sessionId`'s queue, or its text was replaced. */
  followUpQueued(sessionId: string, entry: QueuedFollowUp): void;
  /**
   * A turn carrying `text` was just handed to the agent for `sessionId`.
   * `known` is the label the request already has, as a started follow-up
   * does: it is stored without asking the model again.
   */
  turnStarted(sessionId: string, text: string, known?: string): void;
}

export function createPillLabels(deps: {
  labeller: Labeller;
  catalog: SessionCatalog;
  coordinator: TurnCoordinator;
}): PillLabels {
  const { labeller, catalog, coordinator } = deps;
  // The request each session was last labelled for, so a slow answer for an
  // older request never replaces a newer one.
  const latest = new Map<string, string>();

  return {
    followUpQueued(sessionId, entry) {
      if (!labeller.enabled || entry.label || !entry.followUpId || !entry.text.trim()) return;
      const { followUpId: id, text } = entry;
      void labeller.label(`follow-up:${id}`, text, sessionId).then((label) => {
        // Only a follow-up still waiting gets one: a started or dropped entry
        // has left every report. Asked for by its id, so that the answer it
        // waits for keeps nothing of a dropped one, its files among them. A
        // label of the text it had before an edit is no label for it.
        const waiting = coordinator.pendingFollowUps(sessionId).find((f) => f.followUpId === id);
        if (!label || waiting?.text !== text) return;
        waiting.label = label;
        coordinator.queueChanged(sessionId);
      });
    },

    turnStarted(sessionId, text, known) {
      if (!labeller.enabled || !catalog.saveSessionLabel || !text.trim()) return;
      const source = labelSourceHash(text);
      // Already labelled for this request: an older request still being
      // labelled must not replace it when its answer arrives.
      if (catalog.sessionLabel?.(sessionId)?.source === source) {
        latest.delete(sessionId);
        return;
      }
      if (known) {
        latest.delete(sessionId);
        catalog.saveSessionLabel(sessionId, known, source);
        return;
      }
      latest.set(sessionId, source);
      void labeller.label(`session:${sessionId}`, text, sessionId).then((label) => {
        if (latest.get(sessionId) !== source) return;
        latest.delete(sessionId);
        if (label) catalog.saveSessionLabel?.(sessionId, label, source);
      });
    },
  };
}

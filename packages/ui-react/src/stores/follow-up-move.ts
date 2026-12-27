import type {
  FollowUpPosition,
  QueuedFollowUpView,
  ServerSessionQueue,
} from "@schlessera/brain-ui-sdk/protocol";

/** A move this client asked for and the host has not answered (#6569). */
export interface FollowUpMove {
  /** The follow-up. Another client may be moving the same one. */
  id: string;
  /** Names this move in the host's answer. */
  moveId: string;
  to: FollowUpPosition;
  /** What the reader called it, for the words of a refusal. */
  label: string;
  /** Its connection closed first: the host's next report says what became of it. */
  lost?: boolean;
}

/** The queue after one move. Null when the follow-up, or the one it goes before, is not in it. */
function moved(
  queue: readonly QueuedFollowUpView[],
  { id, to }: Pick<FollowUpMove, "id" | "to">,
): QueuedFollowUpView[] | null {
  const entry = queue.find((e) => e.id === id);
  const rest = queue.filter((e) => e !== entry);
  const at =
    to === "first" ? 0 : to === "last" ? rest.length : rest.findIndex((e) => e.id === to.before);
  return entry && at !== -1 ? [...rest.slice(0, at), entry, ...rest.slice(at)] : null;
}

/** The host's queue as it will be once it has made `moves`, for as long as it has not said so. */
export const inOrder = (
  queue: QueuedFollowUpView[],
  moves: readonly FollowUpMove[] = [],
): QueuedFollowUpView[] => moves.reduce((order, move) => moved(order, move) ?? order, queue);

/** Whether a move does something to this queue. */
export function moves(
  queue: readonly QueuedFollowUpView[],
  move: Pick<FollowUpMove, "id" | "to">,
): boolean {
  const next = moved(queue, move);
  return next !== null && next.some((entry, i) => entry !== queue[i]);
}

/**
 * What a report leaves of the moves in flight. The one it names was made. One
 * whose connection closed is judged by this first report after it. Only the
 * newest is: an earlier one may be hidden by it. `unsure` is that move when its
 * follow-up waits somewhere else: it was not made, or the queue was changed after
 * it, and the list does not say which.
 */
export function movesReported(
  asked: readonly FollowUpMove[],
  frame: ServerSessionQueue,
): { open: FollowUpMove[]; unsure?: FollowUpMove } {
  const lost = asked.findLast((move) => move.lost);
  const open = asked.filter((move) => !move.lost);
  const made = open.findIndex((move) => move.moveId === frame.moved?.moveId);
  if (made !== -1) open.splice(made, 1);
  const listed = frame.followUps.some((entry) => entry.id === lost?.id);
  if (!lost || !listed) return { open };
  const elsewhere = moved(frame.followUps, lost) === null || moves(frame.followUps, lost);
  return elsewhere ? { open, unsure: lost } : { open };
}

import type { PermissionRequest } from "@schlessera/brain-ui-sdk/server";

/**
 * The bridge can wait for session binding and safety recording, then park the
 * card without a client. Keep its original chat and first-display lookup on
 * the host. A permission snapshot copies the request but preserves its input.
 */
interface CalendarCard {
  sessionId: string;
  current(): boolean;
  refresh?: () => void;
}

const cards = new WeakMap<object, CalendarCard>();

export function bindCalendarCard(input: object, card: CalendarCard): void {
  cards.set(input, card);
}

export function approvalSession(request: PermissionRequest, turn: { sessionId: string | null }) {
  return cards.get(request.input)?.sessionId ?? turn.sessionId;
}

/** Refresh only on the first send. Every replay then shows the question the owner saw. */
export function calendarCardCurrent(
  request: PermissionRequest,
  sessionId: string | null,
  sending = false,
): boolean {
  const card = cards.get(request.input);
  if (!card) return true;
  try {
    if (card.sessionId !== sessionId || !card.current()) return false;
    if (sending && card.refresh) {
      card.refresh();
      delete card.refresh;
    }
    return true;
  } catch {
    return false;
  }
}

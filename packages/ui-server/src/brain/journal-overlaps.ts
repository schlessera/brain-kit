/**
 * What a journal change's overlaps say to one reader (#5948, ruling K3). The journal records, for each change, the
 * other turns that touched the same brain path at the same time (`overlappingTurnIds`, `journal-store.ts`), across
 * every account. Served to an account, in a journal entry or in the `steering_change` governance event that mirrors
 * it, the ids keep only that account's turns, and `otherAccountOverlaps` counts the rest: the reader still learns a
 * concurrent writer existed, without an identifier of another account's turn. The stored record is unchanged.
 */

/** A change's overlaps as served: the reader's account's turns, and how many others there are (omitted when none). */
interface ServedOverlaps {
  overlappingTurnIds: string[];
  otherAccountOverlaps?: number;
}

/**
 * Whether a turn is the reader's account's, decided as every other read decides a chat (#5931): by the account rule
 * over the turn's chat (`owns`, which `createApp` gives as `mayActOnSession`). `turnChat` names the chat a turn ran
 * in. A turn with no chat, one whose chat is unknown, and one whose chat or ownership cannot be read is never the
 * reader's: it is counted, never named. Each turn is decided once per reader.
 */
export function overlapReader(
  principalId: string,
  turnChat: (turnId: string) => string | null,
  owns: (sessionId: string, principalId: string) => boolean,
): (turnId: string) => boolean {
  const decided = new Map<string, boolean>();
  return (turnId) => {
    let mine = decided.get(turnId);
    if (mine === undefined) {
      try {
        const chat = turnChat(turnId);
        mine = chat !== null && owns(chat, principalId);
      } catch {
        mine = false;
      }
      decided.set(turnId, mine);
    }
    return mine;
  };
}

/** `overlaps` as served to the reader `mine` decides for: its turns, in their recorded order, and a count of the rest. */
export function servedOverlaps(
  overlaps: readonly string[],
  mine: (turnId: string) => boolean,
): ServedOverlaps {
  const overlappingTurnIds = overlaps.filter((turnId) => mine(turnId));
  const others = overlaps.length - overlappingTurnIds.length;
  return { overlappingTurnIds, ...(others > 0 ? { otherAccountOverlaps: others } : {}) };
}

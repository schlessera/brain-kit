/**
 * The submitted writes a chat's safety page depends on (#6829). A safety read waits for the ones that can change what
 * it says or who may read it, and for no other: the write worker is one queue, so waiting for all of it would let one
 * chat's stalled write hold every chat's page.
 *
 * Each such write is registered where it is submitted, with the chats it can touch. One whose reach is not known is
 * registered for every chat, so an unknown is waited for and never passed over.
 */
import type { Database } from "bun:sqlite";
import type { SafetyTarget } from "@schlessera/brain-ui-sdk/protocol";

/** What one submitted write can touch: any match makes it a reader's concern. */
export interface SafetyWriteReach {
  sessions?: readonly (string | null | undefined)[];
  /** Turns, each belonging to the chat its collection names once that is stored. */
  turns?: readonly (string | null | undefined)[];
  /** Dialogue or safety history owners, by any id they have had. */
  owners?: readonly (string | null | undefined)[];
  /** Logins whose authority the write ends. */
  principals?: readonly string[];
  /** The write opens its turn's collection and names everything that turn belongs to. */
  begins?: boolean;
}
interface SubmittedWrite {
  reach: SafetyWriteReach | "every";
  /** Settles with the write, stored or not; it never rejects. */
  settled: Promise<void>;
}
const submitted = new WeakMap<Database, Set<SubmittedWrite>>();

/** Registers `done`, a write just submitted, until it settles. Returns `done`. */
export function trackSafetyWrite<T>(
  db: Database,
  reach: SafetyWriteReach | "every",
  done: Promise<T>,
): Promise<T> {
  let writes = submitted.get(db);
  if (!writes) submitted.set(db, (writes = new Set()));
  const forget = () => {
    writes.delete(write);
  };
  const write: SubmittedWrite = { reach, settled: done.then(forget, forget) };
  writes.add(write);
  return done;
}

/** A retained owner id's current one: adoption keeps the old id as an alias. */
const canonical = (db: Database, owner: string): string =>
  (
    db.query("SELECT owner_id FROM dialogue_aliases WHERE id=?").get(owner) as {
      owner_id: string;
    } | null
  )?.owner_id ?? owner;
const collectionOf = (db: Database, turnId: string) =>
  db
    .query("SELECT session_id,history_owner_id FROM safety_collections WHERE turn_id=?")
    .get(turnId) as { session_id: string | null; history_owner_id: string } | null;

/** Whether `write` can change `target`'s page or `principalId`'s right to it, as the stored rows now say. */
function concerns(
  db: Database,
  { reach }: SubmittedWrite,
  others: ReadonlySet<SubmittedWrite>,
  principalId: string,
  target: SafetyTarget,
): boolean {
  if (reach === "every" || reach.principals?.includes(principalId)) return true;
  const readTurn = "turnId" in target ? target.turnId : null;
  const own = readTurn === null ? null : collectionOf(db, readTurn);
  const session = "sessionId" in target ? target.sessionId : (own?.session_id ?? null);
  const stored = session
    ? (db.query("SELECT history_owner_id FROM safety_sessions WHERE session_id=?").get(session) as {
        history_owner_id: string;
      } | null)
    : own;
  const owner = stored ? canonical(db, stored.history_owner_id) : null;
  const isOwner = (id: string) => owner !== null && canonical(db, id) === owner;
  if (session !== null && reach.sessions?.includes(session)) return true;
  if (reach.owners?.some((id) => !!id && isOwner(id))) return true;
  const named = !!reach.sessions?.some(Boolean);
  for (const turnId of reach.turns ?? []) {
    if (!turnId) continue;
    if (turnId === readTurn) return true;
    const collection = collectionOf(db, turnId);
    if (collection) {
      if (session !== null && collection.session_id === session) return true;
      if (isOwner(collection.history_owner_id)) return true;
    } else if (
      // A turn nobody has placed yet could be any chat's.
      !named &&
      !reach.begins &&
      ![...others].some(
        (other) =>
          other.reach !== "every" && other.reach.begins && other.reach.turns?.includes(turnId),
      )
    )
      return true;
  }
  return false;
}

/**
 * Settles once every write submitted before this call that concerns `target`, or `principalId`'s authority, has
 * settled. A settled write can place an earlier one in this chat (a turn is bound, a history adopted), so the rest are
 * asked again after each wait. It decides nothing: the caller authorizes and reads after it.
 */
export async function safetyWritesSettled(
  db: Database,
  principalId: string,
  target: SafetyTarget,
): Promise<void> {
  const live = submitted.get(db);
  if (!live?.size) return;
  const before = new Set(live);
  for (;;) {
    for (const write of before) if (!live.has(write)) before.delete(write);
    const waiting = [...before].filter((write) => concerns(db, write, before, principalId, target));
    if (!waiting.length) return;
    await Promise.all(waiting.map((write) => write.settled));
  }
}

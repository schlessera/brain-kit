import type { SessionHistoryMessage } from "../protocol.js";

/**
 * Where a replayed answer keeps its native transcript identity (#5612 item 91). A registered symbol, so a backend and
 * the host agree on it across copies of this package, and a symbol-keyed property, so it travels with the message
 * through the host's copies of it (`{ ...message }`) and never into JSON: no frame, route or provider request carries
 * it. Both backends set it, so the setter is public toolkit on `/server` (docs/decisions/backend-authoring-toolkit.md);
 * only the host reads it, so the reader stays on `/internal`.
 */
const NATIVE_MESSAGE_IDENTITY = Symbol.for("@schlessera/brain-ui-sdk/native-message-identity");

/** A history message read as the symbol-keyed record it also is. */
type Carrier = Record<symbol, unknown>;

/**
 * Records on a replayed answer the identity its runtime gave the transcript entry that ended it (#5612 item 91): an
 * entry id unique in its transcript, which also fixes the branch the entry sits on. Host-only; a failure record is
 * keyed to it, so an edit or a rebranch that writes the same words as a new entry keeps no record of the old one.
 */
export function setNativeMessageIdentity(message: SessionHistoryMessage, identity: string): void {
  if (identity) (message as unknown as Carrier)[NATIVE_MESSAGE_IDENTITY] = identity;
}

/** The native transcript identity a backend recorded on a replayed answer, if any (`setNativeMessageIdentity`). */
export function nativeMessageIdentity(message: SessionHistoryMessage): string | undefined {
  const identity = (message as unknown as Carrier)[NATIVE_MESSAGE_IDENTITY];
  return typeof identity === "string" && identity !== "" ? identity : undefined;
}

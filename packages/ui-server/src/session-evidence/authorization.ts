import { isHumanOwner, type Principal } from "../db/principals.js";
import type { ExportRequester } from "./exports.js";

export interface ExportAuthority {
  /** The live principal, or null when it is unknown, expired or revoked. */
  readonly principal: (id: string) => Principal | null;
  readonly retired: (sessionId: string) => boolean;
  /** Whether this host holds the chat, and it belongs to the principal's account. */
  readonly ownsHeldChat: (sessionId: string, principalId: string) => boolean;
  /** Whether the principal may act on the session its bridge connection is bound to. */
  readonly mayActOnSession: (sessionId: string, principalId: string) => boolean;
}

/**
 * Who may export a session (N3, epic #1767). Over HTTP only the owner in
 * person; an agent reaches exports only through the bridge, whose session the
 * host bound. Read again whenever access continues, so an end of authority
 * ends the export too.
 */
export function mayExport(
  { surface, principalId, sessionId }: ExportRequester,
  authority: ExportAuthority,
): boolean {
  const principal = authority.principal(principalId);
  if (!principal || authority.retired(sessionId)) return false;
  return surface === "api"
    ? isHumanOwner(principal) && authority.ownsHeldChat(sessionId, principalId)
    : authority.mayActOnSession(sessionId, principalId);
}

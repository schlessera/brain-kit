import { createHash } from "node:crypto";

/**
 * The opaque per-principal key a client files queued ask answers under
 * (#910). A client must not replay an answer that one principal submitted
 * over a connection another principal holds, and it cannot read its own
 * principal from an httpOnly cookie. A one-way digest says "same principal or
 * not" without handing the id itself to every page.
 */
export function principalKey(principalId: string): string {
  return createHash("sha256")
    .update(`brain-ui-answer-queue\u0000${principalId}`)
    .digest("base64url")
    .slice(0, 22);
}

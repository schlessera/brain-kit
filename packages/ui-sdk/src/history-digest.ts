/**
 * The bytes both peers hash for incremental history (#6277): the session id,
 * then every bounded history row in order, one JSON text per line. Object keys
 * are sorted by UTF-16 code unit at every depth, so the order in which a
 * parser or an encoding wrote them never changes the digest. The digest is
 * the lowercase hex SHA-256 of the UTF-8 text. JSON escapes every line break,
 * so no row can pass for two.
 *
 * Frame metadata (`stateRoom`, `contextSize`) is not part of a row.
 */
import type { SessionHistoryMessage } from "./protocol.js";

function sortKeys(_key: string, value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  // fromEntries defines own properties, so a `__proto__` key stays data.
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, (value as Record<string, unknown>)[key]]),
  );
}

/** The first line of the hashed text. */
export function historyDigestSession(sessionId: string): string {
  return `${JSON.stringify(sessionId)}\n`;
}

/** One row's line of the hashed text. */
export function historyDigestRow(message: SessionHistoryMessage): string {
  return `${JSON.stringify(message, sortKeys)}\n`;
}

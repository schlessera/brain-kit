/**
 * The connection marker connect publishes beside the sealed token. The host only reads it; disconnect (#5124) removes it.
 *
 * Since #5612 a completed connect's marker names the token record it published: a fresh generation, a space and the
 * record's digest (`googleConnectionMarker`). A token file holding another record than the marker names did not complete
 * its connect (two connects into one home), so Google stays closed for it (`googleConnectionProblem`). A marker connect
 * published before #5612 holds the generation alone and names no record.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { GoogleTokenRecord } from "./envelope.js";

export const GOOGLE_GENERATION_FILE = "connection-generation";

/**
 * What connect writes into the marker before it replaces the token, and
 * keeps there until it publishes the new connection (#5594).
 */
export const GOOGLE_CONNECTING_MARKER = "connecting";

/** A generation (32 hexadecimal digits), optionally a space and the published record's digest (64), and a newline. */
const PUBLISHED = /^([a-f0-9]{32})(?: ([a-f0-9]{64}))?\n$/;
/** The longest published marker. Nothing longer is read. */
const MARKER_MAX_BYTES = 32 + 1 + 64 + 1;
/** Separates the marker's digest from every other digest of a token record (`googleGrantDigest`). */
const CONNECTION_DIGEST = "google-connection-v1";

/**
 * The marker's text, from one bounded, nonblocking read that follows no
 * link: `absent` when there is none, `unknown` when it cannot be read or is
 * not a small regular file.
 */
function markerText(
  home: string,
): { kind: "absent" } | { kind: "unknown" } | { kind: "text"; text: string } {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(home, GOOGLE_GENERATION_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MARKER_MAX_BYTES) return { kind: "unknown" };
    const bytes = Buffer.alloc(MARKER_MAX_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (read === 0) break;
      size += read;
    }
    return { kind: "text", text: bytes.subarray(0, size).toString("utf8") };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unknown" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A missing marker means the stable "legacy" generation for homes connected
 * before markers existed. Unreadable and malformed mean unknown (null);
 * callers must never reuse cached state for an unknown read. Connect writes
 * an invalid marker before replacing a token, so an interrupted publication
 * cannot look like a legacy home.
 */
export function readGoogleGeneration(home: string): string | null {
  const marker = markerText(home);
  if (marker.kind === "absent") return "legacy";
  const published = marker.kind === "text" ? PUBLISHED.exec(marker.text) : null;
  return published ? published[1]! : null;
}

/**
 * A digest of the whole token record (#5612): what a published marker names,
 * and how connect tells the record it stored from another. Never the token.
 */
export function googleConnectionDigest(record: GoogleTokenRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        CONNECTION_DIGEST,
        record.version,
        record.clientId,
        record.clientSecret ?? null,
        record.refreshToken,
        record.account.email,
        record.account.subject ?? null,
        record.scopes,
        record.connectedAt,
      ]),
    )
    .digest("hex");
}

/**
 * The marker a completed connect publishes for the token record it stored
 * (#5612): a fresh generation and the record's digest, without the newline
 * the file adds.
 */
export function googleConnectionMarker(record: GoogleTokenRecord): string {
  return `${randomBytes(16).toString("hex")} ${googleConnectionDigest(record)}`;
}

/** Why the marker keeps Google closed for the home's token. */
export type GoogleConnectionProblem = "connect_incomplete" | "connection_marker_unreadable";

/**
 * Whether the marker keeps Google closed for `record`, the token record the
 * home's file opened to (omitted when none opened), and why; null when it
 * does not. Every call reads the marker again.
 *
 * - `connect_incomplete` (#5594): the marker is exactly the `connecting` one,
 *   so a connect started replacing the token and has not published its
 *   connection; or (#5612) it names another token record than `record`, so
 *   the connect that stored `record` did not complete.
 * - `connection_marker_unreadable` (#5612): the marker cannot be read, or
 *   holds nothing connect writes (a link, a directory, an oversized, empty or
 *   unrecognised file), so whether a connect is in progress is unknown.
 *
 * A missing marker is a legacy home, and a marker connect published before
 * #5612 names no record: neither closes Google.
 */
export function googleConnectionProblem(
  home: string,
  record?: GoogleTokenRecord,
): GoogleConnectionProblem | null {
  const marker = markerText(home);
  if (marker.kind === "absent") return null;
  if (marker.kind === "unknown") return "connection_marker_unreadable";
  if (marker.text === `${GOOGLE_CONNECTING_MARKER}\n`) return "connect_incomplete";
  const published = PUBLISHED.exec(marker.text);
  if (!published) return "connection_marker_unreadable";
  return published[2] && record && published[2] !== googleConnectionDigest(record)
    ? "connect_incomplete"
    : null;
}

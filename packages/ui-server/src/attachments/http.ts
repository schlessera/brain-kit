import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { Context } from "hono";
import { ATTACHMENT_MAX_FILE_BYTES } from "@schlessera/brain-ui-sdk/protocol";
import { DraftError } from "../drafts/errors.js";
import type { LocalOwnership } from "../local/ownership.js";

/** What the attachment routes share: ids, refusals, one upload's body, and an original served back. */

export const DRAFT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export function invalid(message: string): DraftError {
  return new DraftError(400, { error: "ATTACHMENT_INVALID", message });
}

export function attachmentNotFound(): DraftError {
  return new DraftError(404, {
    error: "ATTACHMENT_NOT_FOUND",
    message: "No attachment with this id is available on this host.",
  });
}

export function keyReused(): DraftError {
  return new DraftError(409, {
    error: "ATTACHMENT_KEY_REUSED",
    message: "This Idempotency-Key was used for a different upload.",
  });
}

function tooLarge(limit: number): DraftError {
  return new DraftError(413, {
    error: "ATTACHMENT_TOO_LARGE",
    message: `Files can be up to ${limit / 1_000_000} MB each.`,
    limit,
    bound: "file",
  });
}

export function idempotencyKeyOf(c: Context): string {
  const key = c.req.header("idempotency-key");
  if (!key || !IDEMPOTENCY_KEY.test(key))
    throw invalid("Send an Idempotency-Key of 1–128 letters, digits or ._:-");
  return key;
}

/** The upload's Content-Length, or null when it states none. Refuses an empty file and one over `limit`. */
export function declaredLength(c: Context, limit = ATTACHMENT_MAX_FILE_BYTES): number | null {
  const header = c.req.header("content-length");
  const declared = Number(header);
  if (header === undefined || !Number.isFinite(declared) || declared < 0) return null;
  if (declared > limit) throw tooLarge(limit);
  if (declared === 0) throw invalid("The file is empty.");
  return declared;
}

/**
 * Read an upload's body to its end, handing each chunk to `write`. At most its
 * declared length and `limit`; nothing is buffered whole.
 */
export async function receiveBody(
  c: Context,
  declared: number | null,
  write: (chunk: Uint8Array) => Promise<unknown> = async () => {},
  limit = ATTACHMENT_MAX_FILE_BYTES,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const reader = c.req.raw.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    // The reservation is the declared length: a longer body is refused
    // before its extra bytes reach the disk uncharged.
    if (declared !== null && bytes > declared) {
      await reader.cancel().catch(() => {});
      throw invalid("The body is longer than its Content-Length.");
    }
    // Stop at the first byte past the cap.
    if (bytes > limit) {
      await reader.cancel().catch(() => {});
      throw tooLarge(limit);
    }
    hash.update(value);
    await write(value);
  }
  if (bytes === 0) throw invalid("The file is empty.");
  return { bytes, sha256: hash.digest("hex") };
}

/** Read an upload's body into a new private file at `path`. */
export async function receiveFile(
  c: Context,
  declared: number | null,
  path: string,
  limit?: number,
  own?: LocalOwnership,
): Promise<{ bytes: number; sha256: string }> {
  const handle = await open(path, "wx", 0o600);
  try {
    await own?.claim(path);
    return await receiveBody(c, declared, (chunk) => handle.write(chunk), limit);
  } finally {
    await handle.close();
  }
}

/** A local server won't replace a file it didn't make (#3138). Answered as an original that isn't the recorded one. */
export class PlaceTaken extends Error {
  constructor() {
    super("Another file has this place in the photo set. It was left as it is.");
    this.name = "PlaceTaken";
  }
}

export function originalChanged(
  c: Context,
  message = "The original changed since it was stored. Nothing of it is served.",
): Response {
  return c.json({ error: "ATTACHMENT_CHANGED", message }, 409);
}

/** Verified bytes as a download, or shown inline when `preview` names their image type. */
export function originalResponse(
  bytes: Uint8Array,
  name: string,
  preview: string | null,
): Response {
  return new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]), {
    status: 200,
    headers: {
      "Content-Type": preview ?? "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      "Cache-Control": "no-store",
    },
  });
}

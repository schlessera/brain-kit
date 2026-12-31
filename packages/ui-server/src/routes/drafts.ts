import { readBatch } from "./read-batch.js";
import { Hono, type Context } from "hono";
import { readBodyBytes } from "../middleware/body-limit.js";
import {
  ALLOWED_IMAGE_MEDIA_TYPES,
  MAX_IMAGE_BYTES,
  SESSION_DRAFT_LIMITS,
} from "@schlessera/brain-ui-sdk/protocol";

import type { AppEnv } from "../app-env.js";
import { invalid } from "../drafts/errors.js";
import {
  checkedDraftId,
  checkedIdempotencyKey,
  CONTROL,
  draftSaveContent,
  MAX_SNAPSHOTS,
  preconditionRequired,
  reference,
} from "../drafts/save-request.js";
import {
  DraftAuthError,
  DraftError,
  type DraftImageType,
  type AwaitableDraftStore,
} from "../drafts/store.js";

/**
 * Session draft routes (#979, D52 §6). Mounted behind the auth guard; each
 * store call re-resolves the principal inside its transaction, after the
 * request body has been read, so a credential revoked mid-request commits
 * nothing. Responses are never cached: they carry unsent private text.
 */

/**
 * A save body: the composer's 64 KiB of text and each snapshot's, even at
 * JSON's six-byte escapes, plus 64 KiB for ids (4,390,912 bytes).
 */
const MAX_SAVE_BODY_BYTES = (1 + MAX_SNAPSHOTS) * 6 * SESSION_DRAFT_LIMITS.maxTextBytes + 64 * 1024;
const MAX_BIND_BODY_BYTES = 4 * 1024;
const MAX_NAME_CHARS = 255;
const REVISION = /^"?(\d{1,15})"?$/;

class BodyTooLarge extends Error {}

/** Read at most `limit` bytes, whatever Content-Length claims. */
async function readCapped(c: Context, limit: number): Promise<Uint8Array> {
  const body = await readBodyBytes(c.req.raw, limit, { copyChunks: true });
  if (!body) throw new BodyTooLarge();
  return new Uint8Array(Buffer.concat(body.chunks, body.bytes));
}

async function readJson(c: Context, limit: number): Promise<Record<string, unknown>> {
  const media = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (media !== "application/json") throw new UnsupportedMedia();
  const bytes = await readCapped(c, limit);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid("The body is not valid UTF-8.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid("The body is not valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid("The body must be a JSON object.");
  return value as Record<string, unknown>;
}

class UnsupportedMedia extends Error {}

function draftIdOf(c: Context): string {
  return checkedDraftId(c.req.param("draftId") ?? "");
}

function ifMatchOf(c: Context): number {
  const raw = c.req.header("if-match");
  if (raw === undefined) throw preconditionRequired();
  const match = REVISION.exec(raw.trim());
  if (!match) throw invalid("If-Match must be a revision number.");
  return Number(match[1]);
}

function idempotencyKeyOf(c: Context): string {
  return checkedIdempotencyKey(c.req.header("idempotency-key"));
}

export function createDraftRoutes(store: AwaitableDraftStore): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const run =
    (handler: (c: Context<AppEnv>, principalId: string) => Promise<Response>) =>
    async (c: Context<AppEnv>) => {
      const principal = c.get("principal");
      let response: Response;
      try {
        if (!principal) throw new DraftAuthError();
        response = await handler(c, principal.id);
      } catch (error) {
        if (error instanceof DraftError) response = c.json(error.body, error.status);
        else if (error instanceof DraftAuthError)
          response = c.json({ error: "Authentication required", authRequired: true }, 401);
        else if (error instanceof UnsupportedMedia)
          response = c.json({ error: "unsupported_media_type" }, 415);
        else if (error instanceof BodyTooLarge) {
          const save = c.req.method === "PUT";
          response = c.json(
            {
              error: "DRAFT_TOO_LARGE",
              message: save ? "Draft text is too large." : "This image is too large.",
              limit: save ? store.limits.maxTextBytes : MAX_IMAGE_BYTES,
              bound: save ? "text" : "image",
            },
            413,
          );
        } else throw error;
      }
      response.headers.set("Cache-Control", "no-store");
      return response;
    };

  app.get(
    "/drafts",
    run(async (c, principalId) => {
      await store.settled?.();
      const list = store.list(principalId);
      if (c.req.query("include") !== "body") return c.json(list);
      const revisions = new Map(list.drafts.map((draft) => [draft.draftId, draft.revision]));
      const { values, omitted } = readBatch([...revisions.keys()], (draftId) => {
        try {
          const body = store.get(principalId, draftId);
          return body.revision === revisions.get(draftId) ? body : undefined;
        } catch (error) {
          if (error instanceof DraftAuthError) throw error;
          // Deleted, replaced or unavailable during the read. The summary
          // remains authoritative for the instant at which it was listed.
          return;
        }
      });
      return c.json({
        ...list,
        bodies: values,
        omittedDraftIds: omitted,
        draftCount: list.drafts.length,
      });
    }),
  );

  app.get(
    "/drafts/:draftId",
    run(async (c, principalId) => {
      await store.settled?.();
      return c.json(store.get(principalId, draftIdOf(c)));
    }),
  );

  app.put(
    "/drafts/:draftId",
    run(async (c, principalId) => {
      const draftId = draftIdOf(c);
      const ifMatch = ifMatchOf(c);
      const idempotencyKey = idempotencyKeyOf(c);
      const body = await readJson(c, MAX_SAVE_BODY_BYTES);
      return c.json(
        await store.save(principalId, draftId, {
          ifMatch,
          idempotencyKey,
          ...draftSaveContent(body),
        }),
      );
    }),
  );

  app.post(
    "/drafts/:draftId/attachments",
    run(async (c, principalId) => {
      const draftId = draftIdOf(c);
      const idempotencyKey = idempotencyKeyOf(c);
      const mime = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (!ALLOWED_IMAGE_MEDIA_TYPES.includes(mime as DraftImageType)) throw new UnsupportedMedia();
      const name = c.req.query("name") ?? null;
      if (
        name !== null &&
        (name.length === 0 || name.length > MAX_NAME_CHARS || CONTROL.test(name))
      ) {
        throw invalid(`name must be 1–${MAX_NAME_CHARS} printable characters.`);
      }
      const bytes = await readCapped(c, MAX_IMAGE_BYTES);
      return c.json(
        await store.upload(principalId, draftId, {
          idempotencyKey,
          mime: mime as DraftImageType,
          name,
          bytes,
        }),
      );
    }),
  );

  app.delete(
    "/drafts/:draftId",
    run(async (c, principalId) => {
      await store.remove(principalId, draftIdOf(c), ifMatchOf(c));
      return c.body(null, 204);
    }),
  );

  app.post(
    "/drafts/:draftId/bind",
    run(async (c, principalId) => {
      const draftId = draftIdOf(c);
      let body: Record<string, unknown>;
      try {
        body = await readJson(c, MAX_BIND_BODY_BYTES);
      } catch (error) {
        if (error instanceof BodyTooLarge) throw invalid("The body is too large.");
        throw error;
      }
      return c.json(
        await store.bind(principalId, draftId, {
          sessionId: reference(body.sessionId, "sessionId"),
          requestId: reference(body.requestId, "requestId"),
        }),
      );
    }),
  );

  return app;
}

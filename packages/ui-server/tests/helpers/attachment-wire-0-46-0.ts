import { z } from "zod";
import { sharedFileMetaSchema } from "@schlessera/brain-ui-sdk/schemas";

/**
 * What a 0.46.0 client reads a composer original with, copied verbatim from
 * `@schlessera/brain-ui-sdk@0.46.0`: `attachmentFileSchema`, and each place a
 * draft list, a draft and a transcript message hold one. A photo set (#6581)
 * has to pass here as it is. Never bring this copy up to date.
 */
const openEnumValue = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const attachmentFile = z.looseObject({
  fileId: z.string().regex(/^[a-f0-9-]{36}$/),
  name: z.string().min(1).max(120),
  incomingName: z.string().max(100).optional(),
  path: z.string().min(1).max(512),
  mediaType: z.string().max(130),
  bytes: z.number().int().min(1).max(25_000_000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  kind: openEnumValue,
  reader: openEnumValue,
  trackRejected: z.literal(true).optional(),
  track: sharedFileMetaSchema.optional(),
});
const id = z.string().min(1).max(256);
const fileIds = z.array(z.string().regex(/^[a-f0-9-]{36}$/)).max(10);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const draftList0460 = z.looseObject({
  drafts: z.array(
    z.looseObject({
      draftId: id,
      sessionId: id.nullable(),
      revision: z.number().int().positive(),
      updatedAt: count,
      preview: z.string(),
      attachmentCount: z.number().int().nonnegative().max(4),
      fileCount: z.number().int().nonnegative().max(10).optional(),
    }),
  ),
});

export const draft0460 = z.looseObject({
  draftId: id,
  text: z.string(),
  files: z.array(attachmentFile).max(10).optional(),
  snapshots: z
    .array(
      z.looseObject({
        snapshotId: id,
        requestId: id,
        text: z.string(),
        fileIds,
        state: z.enum(["held", "returned", "dispatched"]),
        createdAt: count,
      }),
    )
    .optional(),
});

export const transcriptMessage0460 = z.looseObject({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  attachmentFiles: z.array(attachmentFile).max(10).optional().catch(undefined),
});

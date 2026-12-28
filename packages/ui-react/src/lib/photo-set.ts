import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { photoSetPhotosResponseSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import { ApiRequestError, requestJson } from "./api-client.js";

/**
 * How many images of a recorded message are the user's own (#6586, #6584). The
 * host counts every picture the model was shown. A photo set's photos and
 * contact sheets are never shown as the user's, because the set has one row, so
 * they are taken off: the set's record lists them.
 */
export function ownImageCount({
  attachmentCount = 0,
  attachmentFiles = [],
}: Pick<SessionHistoryMessage, "attachmentCount" | "attachmentFiles">): number {
  const ofSets = attachmentFiles.flatMap(({ photoSet }) =>
    photoSet?.inline ? [...photoSet.inline.photos, ...photoSet.inline.sheets] : [],
  );
  return attachmentCount - ofSets.length;
}

/** Where the host lists a set's photos. A photo is read at `/{number}` under it. */
export const photosUrl = (root: Pick<BrainUiServices, "apiBase">, setId: string): string =>
  `${root.apiBase()}/attachments/${encodeURIComponent(setId)}/photos`;

/**
 * The numbers of a set's stored photos, ascending, or null when the host does
 * not have the set any more. Throws when the host did not say: `requestFailure`
 * names how.
 */
export async function photoNumbers(
  root: Pick<BrainUiServices, "request">,
  url: string,
  signal: AbortSignal,
): Promise<number[] | null> {
  let body: unknown;
  try {
    body = await requestJson(root.request, url, { cache: "no-store", signal });
  } catch (error) {
    // Only the host's own answer about this set: a proxy or an older host has other 404s.
    if (
      error instanceof ApiRequestError &&
      error.status === 404 &&
      (error.body as { error?: unknown } | null)?.error === "ATTACHMENT_NOT_FOUND"
    )
      return null;
    throw error;
  }
  const parsed = photoSetPhotosResponseSchema.safeParse(body);
  if (!parsed.success) throw new SyntaxError("The list of photos could not be read.");
  return parsed.data.photos.map((photo) => photo.number);
}

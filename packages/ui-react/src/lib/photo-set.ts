import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { photoSetPhotosResponseSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import { ApiRequestError, requestJson, requestResponse } from "./api-client.js";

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

/** The host's own answer `code`: a proxy or an older host has other 404s. */
const hostSays = (error: unknown, ...codes: string[]): boolean =>
  error instanceof ApiRequestError &&
  error.status === 404 &&
  codes.includes((error.body as { error?: string } | null)?.error ?? "");

/**
 * Whether the host answers that it does not have the photo at `url` (#6625).
 * An `<img>` does not say why it failed, so this asks once more. Anything but
 * that answer is false, also a photo that is there after all.
 */
export async function photoGone(
  root: Pick<BrainUiServices, "request">,
  url: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const answer = await requestResponse(root.request, url, { cache: "no-store", signal });
    // Only the answer counts, not the picture.
    await answer.body?.cancel();
    return false;
  } catch (error) {
    return hostSays(error, "PHOTO_NOT_FOUND", "ATTACHMENT_NOT_FOUND");
  }
}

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
    if (hostSays(error, "ATTACHMENT_NOT_FOUND")) return null;
    throw error;
  }
  const parsed = photoSetPhotosResponseSchema.safeParse(body);
  if (!parsed.success) throw new SyntaxError("The list of photos could not be read.");
  return parsed.data.photos.map((photo) => photo.number);
}

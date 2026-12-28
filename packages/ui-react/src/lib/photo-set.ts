import { photoSetPhotosResponseSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import type { ChatMessage } from "../stores/chat-state.js";
import { ApiRequestError, requestJson } from "./api-client.js";

/**
 * How many images of a message are the user's own (#6586). The number of its
 * pictures includes the ones a photo set was shown to the model as, contact
 * sheets and photo frames, which are never shown as the user's: the set has
 * one row. With a set, the user's own are therefore its image originals, as a
 * message with a set never carries an image without one.
 */
export function ownImageCount(
  message: Pick<ChatMessage, "attachments" | "attachmentCount" | "attachmentFiles">,
): number {
  const { attachments, attachmentCount, attachmentFiles = [] } = message;
  const count = attachmentCount ?? attachments?.length ?? 0;
  if (!attachmentFiles.some((file) => file.kind === "photo-set")) return count;
  return Math.min(count, attachmentFiles.filter((file) => file.kind === "image").length);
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

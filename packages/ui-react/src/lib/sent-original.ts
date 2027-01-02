import type { AttachmentFile } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { ApiRequestError, requestResponse } from "./api-client.js";
import { triggerDownload } from "./share.js";

/**
 * The way back to a sent image's stored original (#3988). The host decides on
 * every read who may have it (`GET /api/attachments/:fileId`), so it is asked
 * at the press and never before: drawing a message or opening its preview
 * reads nothing.
 */

/** Why an original did not come. After a `final` one there is no use in asking again. */
export interface OriginalFailure {
  text: string;
  final: boolean;
}

export const originalUrl = (root: Pick<BrainUiServices, "apiBase">, fileId: string): string =>
  `${root.apiBase()}/attachments/${encodeURIComponent(fileId)}`;

const originalName = (file: AttachmentFile) => file.incomingName || file.name || "original";

function failureOf(error: unknown): OriginalFailure {
  if (error instanceof ApiRequestError) {
    const code = (error.body as { error?: string } | null)?.error;
    // The host's own answer: a proxy or an older host has other 404s.
    if (error.status === 404 && code === "ATTACHMENT_NOT_FOUND")
      return { text: "original no longer available", final: true };
    if (error.status === 403) return { text: "original not shared with you", final: true };
    if (error.status === 409) return { text: "original changed since sending", final: true };
  }
  return { text: "Couldn't get the original. Try again.", final: false };
}

/**
 * Shows the original in a tab of its own, or says why not. The tab opens with
 * the press, because a browser blocks one that opens after the host's answer.
 */
export async function openOriginal(
  root: Pick<BrainUiServices, "apiBase" | "request">,
  file: AttachmentFile,
  signal: AbortSignal,
): Promise<OriginalFailure | null> {
  const tab = window.open("", "_blank");
  if (!tab)
    return {
      text: "The browser blocked the new tab. Download the original instead.",
      final: false,
    };
  const url = originalUrl(root, file.fileId);
  try {
    const answer = await requestResponse(root.request, url, { cache: "no-store", signal });
    // Only that it is there counts. The tab reads it for itself.
    await answer.body?.cancel();
    tab.opener = null;
    tab.location.replace(new URL(url, window.location.href).href);
    return null;
  } catch (error) {
    tab.close();
    return failureOf(error);
  }
}

/** Saves the original under its own name, or says why not. */
export async function downloadOriginal(
  root: Pick<BrainUiServices, "apiBase" | "request">,
  file: AttachmentFile,
  signal: AbortSignal,
): Promise<OriginalFailure | null> {
  try {
    const answer = await requestResponse(root.request, originalUrl(root, file.fileId), {
      cache: "no-store",
      signal,
    });
    const blob = await answer.blob();
    if (!signal.aborted)
      triggerDownload(new File([blob], originalName(file), { type: file.mediaType || blob.type }));
    return null;
  } catch (error) {
    return failureOf(error);
  }
}

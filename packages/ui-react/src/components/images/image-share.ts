import type { BrainUiRoot } from "../../root.js";
import { fetchAsFile, type PrepareControl } from "../../lib/share.js";
import {
  SHARE_OPTIMIZED,
  formatBytes,
  optimizeImage,
  optimizedFilename,
} from "../../lib/image-optimize.js";
import type { PreparedShareOption } from "../share/share-menu.js";

/**
 * Share options for one image, used by both the file viewer's header menu and
 * the full-screen image viewer.
 *
 * Two deliberate actions rather than one silently-processed payload:
 *
 * - **Original** ships the bytes untouched. This is the default and the first
 *   entry; a generated image is worth what its pixels are worth.
 * - **Optimized** re-encodes down toward a messaging-friendly size, and only
 *   when that actually changes something — an image already inside the target
 *   falls back to the original rather than being recompressed for show.
 *
 * Both fetch the original, and Optimized re-encodes it, so both prepare their
 * file before the menu shares it (#5861).
 */
export function buildImageShareOptions(
  root: BrainUiRoot,
  url: string,
  filename: string,
  opts: { mime?: string; bytes?: number } = {},
): PreparedShareOption[] {
  const fetchOriginal = (control: PrepareControl) =>
    fetchAsFile(root, url, filename, opts.mime, { ...control, size: opts.bytes });

  return [
    {
      id: "image-original",
      label: "Share original",
      hint: opts.bytes ? `Full quality · ${formatBytes(opts.bytes)}` : "Full quality",
      prepare: async (control) => ({ file: await fetchOriginal(control), title: filename }),
    },
    {
      id: "image-optimized",
      label: "Share optimized",
      hint: `JPEG, up to ${SHARE_OPTIMIZED.maxEdge}px · under ${formatBytes(SHARE_OPTIMIZED.maxBytes)}`,
      prepare: async (control) => {
        const original = await fetchOriginal(control);
        const result = await optimizeImage(original, SHARE_OPTIMIZED);
        // null means "nothing to gain" (already small enough) or "could not be
        // decoded". Either way the original is the right thing to send, and
        // silently sending nothing would be worse than sending more bytes.
        if (!result) return { file: original, title: filename };
        const file = new File([result.blob], optimizedFilename(filename), {
          type: "image/jpeg",
        });
        return { file, title: filename };
      },
    },
  ];
}

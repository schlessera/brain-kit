import type { BrainUiServices } from "../root.js";
import { draftGate } from "./draft-client.js";
import { captureOf, photoSetOf } from "./draft-photos.js";
import { takeLostPhotos } from "./local-work.js";
import { createPhotoCamera } from "./photo-camera.js";
import { createPhotoCapture, type PhotoCapture, type PhotoLink } from "./photo-capture.js";
import { PHOTO_PRESET, reducePhoto } from "./photo-reduce.js";
import { createPhotoSetApi } from "./photo-set-api.js";
import { photosUrl } from "./photo-set.js";
import { finishPhotoSet, SHEET_PHOTO_MAX_EDGE } from "./photo-sheets.js";

/**
 * The capture of one draft's photos with the real camera, host and draft
 * (#6585). Capture mode imports this module on demand. Nothing in the initial
 * bundle may: it brings the camera, the processing and the contact sheets.
 */

/** The short side of a thumbnail: the largest one on screen is 56 px, on a screen of three device pixels each. */
const THUMB_EDGE = 168;

/** A small picture as a data URL, so that no thumbnail keeps a photo in memory. */
async function photoThumb(photo: Blob): Promise<string | undefined> {
  let image: ImageBitmap | undefined;
  try {
    image = await createImageBitmap(photo);
    const scale = Math.min(1, THUMB_EDGE / Math.min(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.7);
  } catch {
    // The strip shows the photo itself.
    return undefined;
  } finally {
    image?.close();
  }
}

function hostLink(root: BrainUiServices): PhotoLink {
  const { connection } = root.stores;
  return {
    online: () => connection.getState().wsStatus === "connected" && navigator.onLine !== false,
    subscribe(changed) {
      const unsubscribe = connection.subscribe((now, before) => {
        if (now.wsStatus !== before.wsStatus) changed();
      });
      window.addEventListener("online", changed);
      window.addEventListener("offline", changed);
      return () => {
        unsubscribe();
        window.removeEventListener("online", changed);
        window.removeEventListener("offline", changed);
      };
    },
  };
}

/** The capture of the message's photos; the same one until they are sent or removed. */
export function captureFor(
  root: BrainUiServices,
  draftId: string,
  sessionId: string | null,
): PhotoCapture {
  return captureOf(root, draftId, sessionId, (entry, link) => {
    const drafts = root.stores.drafts.getState();
    return createPhotoCapture({
      api: createPhotoSetApi(root.apiBase, root.request),
      camera: createPhotoCamera,
      reduce: (source) => reducePhoto(source, PHOTO_PRESET, SHEET_PHOTO_MAX_EDGE),
      thumb: photoThumb,
      finish: (setId, copies, signal) => finishPhotoSet(root, setId, { copies, signal }),
      draft: {
        ...link,
        alone: (run) => draftGate(root)(entry.draftId, entry.sessionId, run),
        answered: (answer, moved) =>
          root.stores.drafts
            .getState()
            .photoSetAnswered(entry.draftId, entry.sessionId, answer, moved),
        deleted: (id) => root.stores.drafts.getState().hostGone(id),
      },
      link: hostLink(root),
      photoUrl: (setId, number) => `${photosUrl(root, setId)}/${number}`,
      maxBytes: drafts.fileLimits?.maxPhotoSetBytes ?? 0,
      set: photoSetOf(drafts.drafts[drafts.resolveId(draftId)]),
      lost: takeLostPhotos(root.localWork, drafts.resolveId(draftId), sessionId),
    });
  });
}

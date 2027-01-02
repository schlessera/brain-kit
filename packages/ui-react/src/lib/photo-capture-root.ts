import type { BrainUiServices } from "../root.js";
import { draftGate, draftMissing } from "./draft-client.js";
import { captureOf, photoSetOf, photosOnline, subscribePhotos } from "./draft-photos.js";
import { takeLostPhotos } from "./local-work.js";
import { createPhotoCamera } from "./photo-camera.js";
import {
  createPhotoCapture,
  type PhotoCapture,
  type PhotoCaptureOptions,
  type PhotoLink,
} from "./photo-capture.js";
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

type Entry = Parameters<Parameters<typeof captureOf>[3]>[0];

function hostLink(root: BrainUiServices, entry: Entry): PhotoLink {
  const { connection, deletions } = root.stores;
  return {
    online: () => photosOnline(root, entry) && navigator.onLine !== false,
    subscribe(changed) {
      let was = photosOnline(root, entry);
      const look = () => {
        const now = photosOnline(root, entry);
        if (now === was) return;
        was = now;
        changed();
      };
      const stops = [
        connection.subscribe(look),
        deletions.subscribe(look),
        subscribePhotos(root, look),
      ];
      window.addEventListener("online", changed);
      window.addEventListener("offline", changed);
      return () => {
        for (const stop of stops) stop();
        window.removeEventListener("online", changed);
        window.removeEventListener("offline", changed);
      };
    },
  };
}

const DEVICES = {
  camera: createPhotoCamera,
  reduce: (source: Blob | HTMLVideoElement) =>
    reducePhoto(source, PHOTO_PRESET, SHEET_PHOTO_MAX_EDGE),
  thumb: photoThumb,
};

/** The capture of the message's photos; the same one until they are sent or removed. */
export function captureFor(
  root: BrainUiServices,
  draftId: string,
  sessionId: string | null,
  devices: Pick<PhotoCaptureOptions, keyof typeof DEVICES> = DEVICES,
): PhotoCapture {
  return captureOf(root, draftId, sessionId, (entry, link) => {
    const drafts = root.stores.drafts.getState();
    // Each call goes out under the login of the moment, so each is asked about: one step of several may
    // come after another login. The photo layer reads a refusal as no answer, and tries again later.
    const host: BrainUiServices = {
      ...root,
      request: async (url, init) => {
        if (!photosOnline(root, entry)) throw new DOMException("Not now", "AbortError");
        return root.request(url, init);
      },
    };
    return createPhotoCapture({
      api: createPhotoSetApi(host.apiBase, host.request),
      ...devices,
      finish: (setId, copies, signal) => finishPhotoSet(host, setId, { copies, signal }),
      draft: {
        ...link,
        alone: (run) => draftGate(root)(entry.draftId, entry.sessionId, run),
        // With another login the draft is not here. Its own reads it from the host again.
        answered(answer, moved) {
          if (entry.login === null)
            root.stores.drafts
              .getState()
              .photoSetAnswered(entry.draftId, entry.sessionId, answer, moved);
        },
        deleted(id) {
          if (entry.login === null) void draftMissing(root, id, entry.sessionId);
        },
      },
      link: hostLink(root, entry),
      photoUrl: (setId, number) => `${photosUrl(root, setId)}/${number}`,
      maxBytes: drafts.fileLimits?.maxPhotoSetBytes ?? 0,
      set: photoSetOf(drafts.drafts[drafts.resolveId(draftId)]),
      lost: takeLostPhotos(root.localWork, drafts.resolveId(draftId), sessionId),
    });
  });
}

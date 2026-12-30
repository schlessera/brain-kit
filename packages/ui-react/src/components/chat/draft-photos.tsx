import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  PhotoCapture as PhotoCaptureScreen,
  PhotoSetItem,
  PhotoSetViewer,
  type PhotoSetItemStatus,
} from "@schlessera/brain-ui-kit";
import { failureNotice } from "@schlessera/brain-ui-kit/internal";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { photoSetOf, removePhotos } from "../../lib/draft-photos.js";
import { formatBytes } from "../../lib/format-bytes.js";
import { captureFor } from "../../lib/photo-capture-root.js";
import type { PhotoCapture, PhotoCaptureState } from "../../lib/photo-capture.js";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";

interface DraftPhotosProps {
  draftId: string;
  sessionId: string | null;
  /** The message field, and the button that opens the attach menu. */
  field: () => HTMLElement | null;
  attach: () => HTMLElement | null;
  /** The camera is closed, and none of its photos worked. */
  onFailed: (sentence: string) => void;
}

/**
 * The photos of the message being written (#6585, design on #6580): the item
 * in the composer, the capture screen and the review. What they show and do is
 * `photo-capture.ts`; this draws it, moves focus, and stops the camera when
 * the page or this view goes. Loaded on demand.
 */
export function DraftPhotos(props: DraftPhotosProps) {
  const { draftId, sessionId } = props;
  const root = useBrainUiRoot();
  const [capture, setCapture] = useState<PhotoCapture | null>(null);
  const set = useRootStore("drafts", (s) => photoSetOf(s.drafts[draftId]));
  useEffect(() => {
    const capture = captureFor(root, draftId, sessionId);
    const unmount = capture.mountView();
    setCapture(capture);
    const hidden = () => {
      if (document.visibilityState === "hidden") capture.stopCamera();
    };
    const leaving = () => capture.stopCamera("leave");
    const returning = (event: PageTransitionEvent) => {
      if (event.persisted) capture.restorePreviews();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leaving);
    window.addEventListener("pageshow", returning);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leaving);
      window.removeEventListener("pageshow", returning);
      // Strict mode or a keyed replacement can mount another view of this draft in the same commit.
      queueMicrotask(unmount);
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- mounted per set (`key`); its draft may get another id, and stays its draft.
  }, [root]);
  useEffect(() => {
    if (set) capture?.seen(set);
  }, [capture, set]);
  return capture ? (
    <Photos {...props} capture={capture} remove={() => removePhotos(root, draftId)} />
  ) : null;
}

function itemStatus({ status, preparing }: PhotoCaptureState): PhotoSetItemStatus | undefined {
  if (preparing) return { state: "preparing" };
  switch (status.state) {
    case "uploading":
    case "offline":
    case "checking":
      return { state: status.state, photos: status.photos };
    default:
      return undefined;
  }
}

function Photos({
  capture,
  remove,
  field,
  attach,
  onFailed,
}: DraftPhotosProps & { capture: PhotoCapture; remove: () => void }) {
  const s = useSyncExternalStore(capture.subscribe, capture.state, capture.state);
  const { show } = capture;
  const [review, setReview] = useState<{ from: "camera" | "message"; selected: number } | null>(
    null,
  );
  // The review belongs to this view. A replacement keeps the draft but starts without the strip.
  const reviewing = review !== null;
  useLayoutEffect(() => {
    if (!reviewing) return;
    capture.review(true);
    return () => capture.review(false);
  }, [capture, reviewing]);
  // A wide screen has no Camera in the attach menu either: a set from the phone never opens its webcam.
  const canTakeMore = !useMediaQuery("(min-width: 900px)");
  const item = useRef<HTMLDivElement>(null);
  const cameraApp = useRef<HTMLInputElement>(null);
  /** Finish goes on with the message; any other way out goes back to where capture was opened. */
  const finished = useRef(false);

  const none = !s.open && s.count === 0 ? failureNotice(s.failures)?.text : undefined;
  useEffect(() => {
    if (!none) return;
    onFailed(none);
    remove();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- said once; the callbacks are new on every render.
  }, [none]);

  const openReview = (from: "camera" | "message") => {
    const failed = s.photos.find((p) => s.failures.some((f) => f.number === p.number));
    const photo = from === "camera" ? s.photos.at(-1) : (failed ?? s.photos[0]);
    if (!photo) return;
    setReview({ from, selected: photo.number });
  };
  const closeReview = () => setReview(null);
  const takeMore = () => {
    finished.current = false;
    capture.open();
    setReview(null);
  };
  const close = () => {
    finished.current = false;
    capture.close();
  };

  return (
    <>
      {s.count > 0 ? (
        <div ref={item} className="mb-2">
          <PhotoSetItem
            count={s.count}
            preview={s.photos[0]?.thumb}
            size={formatBytes(s.bytes)}
            status={itemStatus(s)}
            failures={s.failures}
            lost={s.lost}
            added={s.added}
            onOpen={() => openReview("message")}
            onRemove={() => {
              remove();
              attach()?.focus();
            }}
            onRetry={() => capture.retry()}
            onTakeMore={canTakeMore ? takeMore : undefined}
          />
        </div>
      ) : null}
      <input
        ref={cameraApp}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        data-photo-camera-app=""
        onChange={(event) => {
          capture.add([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      <PhotoCaptureScreen
        open={s.open}
        // `off` is only while it is closed.
        camera={s.camera === "off" ? "starting" : s.camera}
        picture={<video ref={show} autoPlay muted playsInline />}
        count={s.count}
        status={s.status}
        last={s.last}
        failures={s.failures}
        full={s.full}
        catchingUp={s.catchingUp}
        roomFor={s.roomFor}
        torch={s.torch}
        onTorch={capture.setTorch}
        onShutter={capture.shutter}
        onFinish={() => {
          finished.current = true;
          capture.close();
        }}
        onClose={close}
        onReview={() => openReview("camera")}
        onRetry={() => capture.retry()}
        onStartCamera={capture.startCamera}
        onOpenCameraApp={() => cameraApp.current?.click()}
        returnFocus={() => (finished.current ? field() : attach())}
      />
      {review ? (
        <PhotoSetViewer
          key={s.setGeneration}
          mode="review"
          open
          from={review.from}
          photos={s.photos}
          selected={review.selected}
          onSelect={(selected) => setReview({ ...review, selected })}
          onClose={closeReview}
          onCamera={review.from === "camera" ? closeReview : canTakeMore ? takeMore : undefined}
          returnFocus={
            review.from === "camera"
              ? undefined
              : () => item.current?.querySelector("button") ?? attach()
          }
          onRetry={capture.retry}
          onDelete={(number) => {
            // Without its only photo the review has nothing to show: back to the camera.
            if (s.photos.length === 1) {
              if (review.from === "camera" || !canTakeMore) closeReview();
              else takeMore();
            }
            capture.remove(number);
          }}
        />
      ) : null}
    </>
  );
}

import { useEffect, useState } from "react";
import { AttachmentRow, photoCount } from "@schlessera/brain-ui-kit";
import type { PhotoSetSummary } from "@schlessera/brain-ui-sdk/protocol";
import { formatBytes } from "../../lib/format-bytes.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { loadReports, requestFailure } from "../../lib/load-failures.js";
import { photoNumbers, photosUrl } from "../../lib/photo-set.js";
import { useBrainUiRoot } from "../../root-context.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";

const LazySentPhotoViewer = eagerLazyChunk(() =>
  import("./sent-photo-viewer.js").then((m) => ({ default: m.SentPhotoViewer })),
);

/** Why a set's list of photos failed to load, once per set and cause until it loads. */
const LIST_REPORTS = loadReports("PHOTO_SET", "The photos of a set");

/**
 * A photo set in the user's message (#6586, design on #6580 §5): one row for
 * the whole set, which opens its photos. The count and size are the
 * message's own record. The numbers and the pictures come from the host, so
 * the row is the same after a reload and on another device.
 */
export function SentPhotoSet({ setId, set }: { setId: string; set: PhotoSetSummary }) {
  const root = useBrainUiRoot();
  const url = photosUrl(root, setId);
  /** The photos' numbers, that the host no longer has them, that it did not say, or not answered yet. */
  const [listed, setListed] = useState<readonly number[] | "gone" | "failed" | null>(null);
  const [opened, setOpened] = useState(false);
  const [asks, setAsks] = useState(0);
  const size = formatBytes(set.bytes);

  // A held message's set may still gain a photo: its record then changes, and the list with it.
  useEffect(() => {
    const controller = new AbortController();
    photoNumbers(root, url, controller.signal).then(
      (numbers) => {
        if (controller.signal.aborted) return;
        setListed(numbers ?? "gone");
        LIST_REPORTS.loaded(root, url);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setListed("failed");
        LIST_REPORTS.failed(root, url, requestFailure(error));
      },
    );
    return () => controller.abort();
  }, [root, url, set.count, set.lastNumber, asks]);

  const press = () => {
    setOpened(true);
    if (listed !== "failed") return;
    setListed(null);
    setAsks((n) => n + 1);
  };
  const numbers = Array.isArray(listed) ? (listed as readonly number[]) : null;
  const gone = listed === "gone";
  return (
    <div data-sent-photo-set={setId}>
      <AttachmentRow
        kind="image"
        label={photoCount(set.count)}
        meta={gone ? "No longer stored on this host" : size}
        preview={{
          ...(numbers?.length ? { src: `${url}/${numbers[0]}` } : {}),
          stack: set.count > 1,
        }}
        {...(gone ? { actionIcon: "" as const } : { onClick: press })}
      />
      {/* Only after a press: a row that still opens has nothing to report by itself. */}
      <p role="status" className="text-xs text-muted-foreground">
        {opened && listed === "failed" ? (
          <span className="block pt-2">Couldn't load these photos. Open them again to retry.</span>
        ) : null}
      </p>
      {opened && numbers ? (
        <LazyChunkBoundary
          label="sent-photo-viewer"
          variant="dialog"
          title="Photos"
          message="Couldn’t load the photo viewer. Retry when back online."
          onDismiss={() => setOpened(false)}
        >
          <LazySentPhotoViewer
            url={url}
            numbers={numbers}
            size={size}
            onClose={() => setOpened(false)}
          />
        </LazyChunkBoundary>
      ) : null}
    </div>
  );
}

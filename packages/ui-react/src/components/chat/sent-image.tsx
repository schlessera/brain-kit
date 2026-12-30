import { AttachmentRow } from "@schlessera/brain-ui-kit";
import type { AttachmentFile, AttachmentReadEntry } from "@schlessera/brain-ui-sdk/protocol";
import { useEffect, useRef, useState } from "react";
import { isSvg } from "../../lib/image-frames.js";
import {
  downloadOriginal,
  openOriginal,
  originalUrl,
  type OriginalFailure,
} from "../../lib/sent-original.js";
import { attachmentRowProps } from "../../lib/track-attachment.js";
import { useBrainUiRoot } from "../../root-context.js";
import { ImageViewerDialog } from "../images/zoomable-image.js";

/** Gets one original, one press at a time, and holds why the last press failed. */
function useOriginal(file: AttachmentFile) {
  const root = useBrainUiRoot();
  const [failure, setFailure] = useState<OriginalFailure | null>(null);
  const mounted = useRef<AbortController>(null);
  const busy = useRef(false);
  useEffect(() => {
    const controller = (mounted.current = new AbortController());
    return () => controller.abort();
  }, []);

  const get = async (how: typeof openOriginal) => {
    const signal = mounted.current?.signal;
    if (!signal || busy.current) return;
    busy.current = true;
    setFailure(null);
    const failed = await how(root, file, signal);
    busy.current = false;
    if (!signal.aborted) setFailure(failed);
  };
  return { failure, get };
}

/**
 * One image original of the user's message, as one row
 * (`docs/decisions/sent-image-display.md`). With its preview the row opens the
 * viewer, and the ways to the original are in there. Without one the row opens
 * the original itself, or downloads one that no tab can show. Neither tells anything about what the agent read; an
 * SVG's row says what the host recorded of its source.
 */
export function SentImage({
  file,
  preview,
  previewMissing = false,
  place,
  reads,
}: {
  file: AttachmentFile;
  /** The frame the message sent of this original, by its `fileId`. */
  preview?: string;
  /** The message's other images have their previews here and this one has none. After a reload none has one, which is no failure. */
  previewMissing?: boolean;
  /** "1 of 2", for a name another image of the message has too. */
  place?: string;
  /** The host's records of this original, or undefined while they are unknown. */
  reads?: readonly AttachmentReadEntry[];
}) {
  const root = useBrainUiRoot();
  const [viewing, setViewing] = useState(false);
  const { failure, get } = useOriginal(file);
  // What the host shows in a tab. It gives every other image only as a download: an SVG, because it can carry
  // script, and one it has no reader for, such as a HEIC. A tab for one of those would stay empty.
  const opens = file.reader === "image" && !isSvg(file);
  const lost = failure?.final === true;
  const open = opens && !lost ? () => void get(openOriginal) : undefined;
  const download = lost ? undefined : () => void get(downloadOriginal);

  const row = attachmentRowProps(file, reads);
  const [facts, ...notes] = [row.meta ?? []].flat();
  const known = [facts, place].filter(Boolean).join(" \u00b7 ");
  const press = preview ? () => setViewing(true) : (open ?? download);
  return (
    <div data-sent-image={file.fileId}>
      <AttachmentRow
        {...row}
        meta={[
          known,
          ...notes,
          ...(previewMissing && !preview ? ["preview not available"] : []),
          ...(lost ? [failure.text] : []),
        ]}
        {...(preview
          ? { preview: { src: preview, large: true, state: "ready" as const } }
          : previewMissing
            ? { preview: { large: true, state: "failed" as const } }
            : {})}
        {...(press
          ? {
              onClick: press,
              openLabel: preview ? "Open preview" : opens ? "Open original" : "Download original",
              actionIcon: preview ? ("enlarge" as const) : ("next" as const),
            }
          : {})}
      />
      {/* The viewer says it itself while it is open. */}
      <p role="status" className="text-xs text-muted-foreground">
        {failure && !viewing ? (
          <span className={lost ? "sr-only" : "block pt-2"}>{failure.text}</span>
        ) : null}
      </p>
      {viewing && preview ? (
        <ImageViewerDialog
          src={preview}
          alt={row.label}
          filename={row.label}
          mime={file.mediaType}
          bytes={file.bytes}
          original={{
            name: row.label,
            meta: known,
            note: failure?.text,
            onOpen: open,
            onDownload: download,
          }}
          // What is shared is the original, never the smaller preview under its name.
          shareSrc={lost ? null : originalUrl(root, file.fileId)}
          onClose={() => setViewing(false)}
        />
      ) : null}
    </div>
  );
}

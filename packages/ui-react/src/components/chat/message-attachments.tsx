import { AttachmentRow } from "@schlessera/brain-ui-kit";
import type {
  AttachmentFile,
  AttachmentReadEntry,
  SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import { useStore } from "zustand";
import { attachmentRowProps, trackRowProps } from "../../lib/track-attachment.js";
import { useBrainUiRoot } from "../../root-context.js";
import type { MessageAttachment } from "../../stores/chat-store.js";
import { SentImage } from "./sent-image.js";
import { SentPhotoSet } from "./sent-photo-set.js";

const NO_READS: Record<string, AttachmentReadEntry[]> = {};
const NO_FILE_READS: AttachmentReadEntry[] = [];

export function SentTrackFiles({ files }: { files: SharedFileMeta[] }) {
  return (
    <div className="grid gap-2">
      {files.map((file) => (
        <AttachmentRow key={file.path} {...trackRowProps(file)} />
      ))}
    </div>
  );
}

/**
 * The pictures of a message whose original is among its files, by that
 * original's id, and those without one. Only the id the frame was sent with
 * counts: a name, a place or a size can be another file's.
 */
export function pairPreviews(
  attachments: readonly MessageAttachment[] = [],
  files: readonly AttachmentFile[] = [],
): { paired: Map<string, string>; loose: MessageAttachment[] } {
  const paired = new Map<string, string>();
  const loose: MessageAttachment[] = [];
  for (const a of attachments) {
    const own =
      a.fileId !== undefined &&
      !paired.has(a.fileId) &&
      files.some((f) => f.fileId === a.fileId && f.kind === "image" && !f.photoSet);
    if (own) paired.set(a.fileId!, a.previewUrl);
    else loose.push(a);
  }
  return { paired, loose };
}

/** "1 of 2" for each image that shares its name with another of the message, by its id. */
function placesOfNames(files: readonly AttachmentFile[]): Map<string, string> {
  const byName = new Map<string, AttachmentFile[]>();
  for (const f of files) {
    if (f.kind !== "image" || f.photoSet) continue;
    const name = f.incomingName || f.name;
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  return new Map(
    [...byName.values()]
      .filter((same) => same.length > 1)
      .flatMap((same) => same.map((f, i) => [f.fileId, `${i + 1} of ${same.length}`] as const)),
  );
}

const NO_PREVIEWS: ReadonlyMap<string, string> = new Map();

/**
 * A sent message's composer originals (#3155), each with what the agent read
 * of it. Reads are the host's records for the session in view (#3589); until
 * they arrive, or on a host without them, the rows claim nothing about
 * reading. Its own subscription, so a read re-renders only these rows. A
 * photo set is one row that opens its photos, and so is an image with the
 * preview it was sent with.
 */
export function SentFiles({
  files,
  previews = NO_PREVIEWS,
}: {
  files: AttachmentFile[];
  /** `pairPreviews` of the message. */
  previews?: ReadonlyMap<string, string>;
}) {
  const root = useBrainUiRoot();
  const sessionId = useStore(root.stores.chat, (s) => s.activeSessionId);
  const reads = useStore(root.stores.attachmentReads, (s) =>
    s.supported && sessionId && s.loaded[sessionId] ? (s.reads[sessionId] ?? NO_READS) : null,
  );
  const places = placesOfNames(files);
  return (
    <div className="grid max-w-[420px] gap-2" data-sent-files="">
      {files.map((file) => {
        const read = reads ? (reads[file.fileId] ?? NO_FILE_READS) : undefined;
        return file.photoSet ? (
          <SentPhotoSet key={file.fileId} setId={file.fileId} set={file.photoSet} />
        ) : file.kind === "image" ? (
          <SentImage
            key={file.fileId}
            file={file}
            preview={previews.get(file.fileId)}
            previewMissing={previews.size > 0}
            place={places.get(file.fileId)}
            reads={read}
          />
        ) : (
          <AttachmentRow key={file.fileId} {...attachmentRowProps(file, read)} />
        );
      })}
    </div>
  );
}

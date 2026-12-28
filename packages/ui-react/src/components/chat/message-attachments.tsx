import { AttachmentRow } from "@schlessera/brain-ui-kit";
import type {
  AttachmentFile,
  AttachmentReadEntry,
  SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import { useStore } from "zustand";
import { attachmentRowProps, trackRowProps } from "../../lib/track-attachment.js";
import { useBrainUiRoot } from "../../root-context.js";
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
 * A sent message's composer originals (#3155), each with what the agent read
 * of it. Reads are the host's records for the session in view (#3589); until
 * they arrive, or on a host without them, the rows claim nothing about
 * reading. Its own subscription, so a read re-renders only these rows. A
 * photo set is one row that opens its photos.
 */
export function SentFiles({ files }: { files: AttachmentFile[] }) {
  const root = useBrainUiRoot();
  const sessionId = useStore(root.stores.chat, (s) => s.activeSessionId);
  const reads = useStore(root.stores.attachmentReads, (s) =>
    s.supported && sessionId && s.loaded[sessionId] ? (s.reads[sessionId] ?? NO_READS) : null,
  );
  return (
    <div className="grid gap-2" data-sent-files="">
      {files.map((file) =>
        file.photoSet ? (
          <SentPhotoSet key={file.fileId} setId={file.fileId} set={file.photoSet} />
        ) : (
          <AttachmentRow
            key={file.fileId}
            {...attachmentRowProps(file, reads ? (reads[file.fileId] ?? NO_FILE_READS) : undefined)}
          />
        ),
      )}
    </div>
  );
}

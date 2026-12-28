import type { DraftRef } from "@schlessera/brain-ui-sdk/protocol";

import type { MessageAttachment } from "../attachments/context.js";
import type { WsHost } from "./host.js";
import type { QueuedFollowUp } from "./turns.js";

/**
 * A message's photo set is no longer the one that was checked (#6581): its
 * message was taken back and the set changed while the message waited.
 */
export class PhotoSetChanged extends Error {
  constructor() {
    super(
      "The photo set was changed while the message was being sent. Finish the set, then send the message again.",
    );
  }
}

/** A message's originals as the draft store reads them: their ids, and the digest each photo set was checked at. */
function checkedFiles(files: readonly MessageAttachment[] | undefined) {
  if (!files?.length) return {};
  return {
    fileIds: files.map((file) => file.fileId),
    photoSets: Object.fromEntries(
      files.filter((file) => file.kind === "photo-set").map((file) => [file.fileId, file.sha256]),
    ),
  };
}

/**
 * Refuse a request whose photo set changed since it was checked, before the
 * agent reads about it (#6581). Admission can take seconds, and acceptance
 * decides again (`acceptDraft`) only once the agent has started.
 */
export async function requireUnchangedPhotoSets(
  { drafts }: Pick<WsHost, "drafts">,
  request: Pick<QueuedFollowUp, "draftRef" | "requestId" | "attachmentFiles">,
  sessionId: string | null,
): Promise<void> {
  const { draftRef, requestId, attachmentFiles } = request;
  if (!drafts || !draftRef || !attachmentFiles?.some((file) => file.kind === "photo-set")) return;
  // Read after every earlier save on the write channel.
  await drafts.settled?.();
  const unchanged = drafts.photoSetsUnchanged({
    draftId: draftRef.draftId,
    ...(requestId ? { requestId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...checkedFiles(attachmentFiles),
  });
  if (!unchanged) throw new PhotoSetChanged();
}

/**
 * Settle a chat message's draft at the moment the host accepted the message
 * (#979): its `session_info`, or its `status: queued`. Storage failure never
 * affects the turn; the draft simply stays, which loses nothing.
 *
 * `onPhotoSetChanged` is told when nothing was accepted because a photo set
 * of the message is no longer the one that was checked (#6581). The caller
 * then refuses the message.
 */
export function acceptDraft(
  host: WsHost,
  input: {
    draftRef?: DraftRef;
    sourceSessionId?: string;
    sessionId: string;
    resumed: boolean;
    requestId?: string;
    principalId: string;
    attachmentFiles?: readonly MessageAttachment[];
  },
  onPhotoSetChanged: (error: PhotoSetChanged) => void,
): void {
  const { draftRef } = input;
  if (!host.drafts || !draftRef) return;
  const failed = () => {
    // Identity only: draft text and images never reach a log.
    host.log.emit({
      severityText: "WARN",
      body: "accepted message's draft could not be settled; it stays",
      attributes: { "session.id": input.sessionId },
    });
  };
  try {
    const done = host.drafts.accept({
      draftRef,
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
      sessionId: input.sessionId,
      resumed: input.resumed,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      principalId: input.principalId,
      ...checkedFiles(input.attachmentFiles),
    });

    void Promise.resolve(done)
      .then((outcome) => {
        if (outcome === "changed") onPhotoSetChanged(new PhotoSetChanged());
      })
      .catch(failed);
  } catch {
    failed();
  }
}

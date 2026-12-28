import type {
  ChatAttachmentReference,
  ChatImageAttachment,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AwaitableDraftStore } from "../drafts/store.js";
import { createHash } from "node:crypto";
import { toMessageFile, withFrames, type MessageAttachment } from "./context.js";
import { attachmentRoot } from "./files.js";
import { FILE_ID } from "./store.js";
import { brokenParts, verifyOriginals } from "./verify.js";

/**
 * Resolve a chat message's composer-original references against the host's
 * own records (#3153). The client supplies ids only: path, kind, size and
 * digest come from the record, and the bytes on disk must still match it.
 *
 * A message from a draft may name only files minted for that draft
 * (lineage) that its saved revision or outgoing snapshot still binds. A
 * retry, which has no draft, may name only files a message of its own session
 * already references. Anything else is refused; attaching a file grants no
 * path, ownership or execution authority.
 *
 * A draft's photo set (#6581) is sent only from the outgoing snapshot of its
 * own request, which keeps the set finished. A save can take that snapshot
 * back while the message waits, so the set's digest travels with the message
 * and is decided again before the agent reads it and where the message is
 * accepted (`photoSetsUnchanged`, `packages/ui-server/src/drafts/store.ts`).
 */
export async function resolveAttachmentRefs(
  brainRoot: string | undefined,
  store:
    | Pick<
        AwaitableDraftStore,
        "attachments" | "attachmentRef" | "photos" | "sheets" | "photoSetsUnchanged" | "settled"
      >
    | undefined,
  refs: readonly ChatAttachmentReference[] | undefined,
  scope: { draftId?: string; requestId?: string; sessionId?: string },
  images: readonly ChatImageAttachment[] = [],
): Promise<MessageAttachment[]> {
  const frameIds = images.flatMap((i) => (i.fileId ? [i.fileId] : []));
  if (!refs?.length) {
    if (frameIds.length) throw Error("An image names an original the message does not attach.");
    return [];
  }
  if (!brainRoot || !store) throw Error("File attachments are unavailable on this host.");
  const ids = refs.map((r) => r.fileId);
  if (ids.some((id) => !FILE_ID.test(id)) || new Set(ids).size !== ids.length)
    throw Error("An attached file is listed twice or malformed.");
  // Read after every earlier save and acceptance on the write channel.
  await store.settled?.();
  const rows = store.attachments(ids);
  const validated: Array<{ id: string; row: NonNullable<ReturnType<typeof rows.get>> }> = [];
  for (const id of ids) {
    const row = rows.get(id);
    if (!row || row.state !== "stored")
      throw Error("An attached file is no longer available. Attach it again.");
    const bound = scope.draftId
      ? row.draft_id === scope.draftId &&
        (store.attachmentRef(id, "draft", scope.draftId) ||
          store.attachmentRef(id, "outgoing", scope.draftId))
      : scope.sessionId !== undefined && store.attachmentRef(id, "message", scope.sessionId);
    if (!bound) throw Error("An attached file does not belong to this draft. Attach it again.");
    if (
      row.photo_set &&
      scope.draftId &&
      !store.photoSetsUnchanged({
        draftId: scope.draftId,
        requestId: scope.requestId,
        fileIds: [id],
        photoSets: { [id]: row.sha256 },
      })
    )
      throw Error(
        row.photo_set.state === "open"
          ? "The photo set isn't finished. Finish it, then send the message."
          : "Save the message with its photo set before sending it.",
      );
    validated.push({ id, row });
  }
  let root: string;
  try {
    root = await attachmentRoot(brainRoot);
  } catch {
    throw Error("An attached original is missing. Attach it again.");
  }
  const checks = await verifyOriginals(
    root,
    store,
    validated.map(({ row }) => row),
  );
  const result: MessageAttachment[] = [];
  for (let i = 0; i < validated.length; i++) {
    const check = checks[i]!;
    if (!check.ok && check.photos) {
      const { what, verb } = brokenParts(check.photos);
      throw Error(
        `The photo set can't be sent: ${what} ${verb} missing or changed since stored.${check.photos.length ? "" : " Open the set and finish it again."}`,
      );
    }
    if (!check.ok)
      throw Error(
        check.reason === "changed"
          ? "An attached original changed since it was stored. Attach it again."
          : "An attached original is missing. Attach it again.",
      );
    const { row } = validated[i]!;
    result.push(withFrames(toMessageFile(row, store), images));
  }
  for (const image of images) checkFrame(image, result, store);
  return result;
}

/** Refuse a frame that is no part of what the message attaches. A contact sheet must be the stored one (#6584). */
function checkFrame(
  { fileId, photo, sheet, data }: ChatImageAttachment,
  files: readonly MessageAttachment[],
  store: Pick<AwaitableDraftStore, "photos" | "sheets">,
): void {
  const file = files.find((each) => each.fileId === fileId);
  if (fileId && !file?.photoSet && file?.kind !== "image")
    throw Error("An image names an original the message does not attach.");
  if (!file?.photoSet) return;
  const once = (sent: readonly number[] = [], number: number) =>
    sent.filter((each) => each === number).length === 1;
  const { inline } = file.photoSet;
  if (photo !== undefined && sheet === undefined && once(inline?.photos, photo)) {
    if (store.photos(file.fileId).some((each) => each.number === photo && !each.deleted)) return;
  } else if (sheet !== undefined && photo === undefined && once(inline?.sheets, sheet)) {
    const sha256 = createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
    if (store.sheets(file.fileId).some((each) => each.number === sheet && each.sha256 === sha256))
      return;
  }
  throw Error("An image isn't part of the photo set it names. Open the set and finish it again.");
}

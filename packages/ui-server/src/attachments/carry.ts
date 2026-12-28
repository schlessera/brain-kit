import {
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_MAX_TOTAL_BYTES,
  type AttachmentFile,
  type ChatAttachmentReference,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AwaitableDraftStore } from "../drafts/store.js";
import type { MessageAttachment } from "./context.js";
import { attachmentRoot } from "./files.js";
import { envelopeBytes } from "./photo-sets.js";
import { FILE_ID, toAttachmentFile, type AttachmentRow } from "./store.js";
import { photoNumbers, verifyOriginals } from "./verify.js";

/**
 * Whether a turn on `backendId` is offered the host's `read_attachment` (#3154): the two first-party backends, as
 * Apify and compute are. A handoff carries a readable original only to one of these (#5708).
 */
export function backendReadsAttachments(backendId: string): boolean {
  return backendId === "claude" || backendId === "pi";
}

/** What an original is called where the owner sees it. */
const shown = (row: AttachmentRow) => row.incoming_name || row.stored_name;

/** "a" / "a and b" / "a, b and c". */
function listed(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Why a destination on `backendId` can't admit these carried originals, or
 * null when it can. An original with a reader reaches the agent through
 * `read_attachment`, which a backend never offered it can't call. Checked
 * when the handoff is verified and again on the backend routing resolves,
 * which may differ when the chosen profile is gone by then.
 */
export function carriedAdmissionRefusal(
  backendId: string,
  files: readonly { name: string; reader: string }[],
): string | null {
  if (backendReadsAttachments(backendId)) return null;
  const unreadable = files.filter((file) => file.reader !== "none");
  if (!unreadable.length) return null;
  return `${backendId} can't read ${listed(unreadable.map((file) => file.name))}. Uncheck ${unreadable.length === 1 ? "it" : "them"} or choose another profile.`;
}

/**
 * Resolve the source chat's originals a handoff carries (#5708,
 * docs/decisions/handoff-attachments.md). The client names ids only; each must
 * be referenced by a message of the source session, uploaded by the requesting
 * principal's account, still stored, and byte-identical to its record. The
 * destination then admits them as it would a composer attachment: the message
 * envelope, and a reader for every original that has one. Kind and reader come
 * from the record unchanged.
 *
 * Throws an `Error` whose message the sheet shows. An original that is not the
 * caller's, or not the source's, is never named in it.
 */
export async function resolveCarriedAttachments(input: {
  brainRoot: string | undefined;
  store:
    | Pick<
        AwaitableDraftStore,
        "attachments" | "attachmentRef" | "attachmentUploadedBy" | "photos" | "settled"
      >
    | undefined;
  refs: readonly ChatAttachmentReference[] | undefined;
  sourceSessionId: string;
  principalId: string;
  destinationBackendId: string;
  /**
   * Restore the source's own references to originals its first message carried, when the source is itself a
   * handoff destination whose write failed (`restoreCarriedReferences`). Run before they are checked.
   */
  restore?: (fileIds: readonly string[]) => Promise<void>;
}): Promise<MessageAttachment[]> {
  const { brainRoot, store, refs, sourceSessionId, principalId, destinationBackendId } = input;
  if (!refs?.length) return [];
  if (!brainRoot || !store) throw Error("This server can't carry attached files.");
  const ids = refs.map((ref) => ref.fileId);
  if (ids.some((id) => !FILE_ID.test(id)) || new Set(ids).size !== ids.length)
    throw Error("An attached file is listed twice or malformed.");
  if (ids.length > ATTACHMENT_MAX_FILES)
    throw Error(`A new chat takes at most ${ATTACHMENT_MAX_FILES} attached files.`);
  const rows: AttachmentRow[] = [];
  await input.restore?.(ids);
  try {
    // Read after every earlier acceptance on the write channel: a message's reference is written there.
    await store.settled?.();
    const found = store.attachments(ids);
    for (const id of ids) {
      const row = found.get(id);
      if (
        !row ||
        !store.attachmentRef(id, "message", sourceSessionId) ||
        !store.attachmentUploadedBy(id, principalId)
      )
        throw Error("An attached file isn't part of the source chat.");
      rows.push(row);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "An attached file isn't part of the source chat."
    )
      throw error;
    throw Error("The server couldn't check the attached files. Try again.");
  }
  const gone = rows.filter((row) => row.state !== "stored");
  if (gone.length)
    throw Error(
      `${listed(gone.map(shown))} ${gone.length === 1 ? "is" : "are"} no longer stored. Uncheck ${gone.length === 1 ? "it" : "them"} and try again.`,
    );
  let root: string;
  try {
    root = await attachmentRoot(brainRoot);
  } catch {
    throw Error(`${listed(rows.map(shown))} can't be read on this server.`);
  }
  const checks = await verifyOriginals(root, store, rows);
  const broken = rows.flatMap((row, index) => {
    const check = checks[index]!;
    if (check.ok) return [];
    return [check.photos ? `${shown(row)} (${photoNumbers(check.photos)})` : shown(row)];
  });
  if (broken.length)
    throw Error(
      `${listed(broken)} ${broken.length === 1 ? "is" : "are"} missing or changed since ${broken.length === 1 ? "it was" : "they were"} attached. Uncheck ${broken.length === 1 ? "it" : "them"} and try again.`,
    );
  if (envelopeBytes(rows) > ATTACHMENT_MAX_TOTAL_BYTES)
    throw Error("The attached files are larger than one message takes. Uncheck some.");
  const refused = carriedAdmissionRefusal(
    destinationBackendId,
    rows.map((row) => ({ name: shown(row), reader: row.reader })),
  );
  if (refused) throw Error(refused);
  // No image frame travels with a carried original: the agent has its path, as for an image past the frame budget.
  return rows.map((row) => asCarried(toAttachmentFile(row)));
}

/**
 * An original as a handoff destination's message carries it: no image frame travels with it, and a track travels as
 * its path only, since its parsed summary would put coordinates in the prompt before any provider mask applies. The
 * agent reads it through `read_attachment`, which applies them. A Retry of that message replays the same shape.
 */
export function asCarried(file: AttachmentFile): MessageAttachment {
  const { track: _track, ...rest } = file;
  return { ...rest, ...(file.kind === "image" ? { inline: false } : {}) };
}

/**
 * Write again a handoff destination's own references to originals its first message carried (#5708), for those of
 * `fileIds` that are among them and whose reference is missing: the write at naming failed, or the process stopped
 * before it ran. Reads the carried ids and source from the destination's durable records (its link and its first
 * message), and references only what a message of that source still references and is still stored
 * (`carryAttachments`). Never rejects: a reference still missing refuses only that file's read.
 */
export async function restoreCarriedReferences(
  host: {
    catalog: Pick<import("../ws/session-catalog.js").SessionCatalog, "carriedAttachments">;
    drafts: Pick<AwaitableDraftStore, "carryAttachments" | "settled"> | null | undefined;
  },
  sessionId: string,
  fileIds: readonly string[],
): Promise<void> {
  try {
    if (!host.drafts || !fileIds.length) return;
    const carried = host.catalog.carriedAttachments?.(sessionId);
    const wanted = fileIds.filter((id) => carried?.fileIds.includes(id));
    if (!carried || !wanted.length) return;
    await host.drafts.carryAttachments({
      sourceSessionId: carried.sourceSessionId,
      sessionId,
      fileIds: wanted,
    });
    await host.drafts.settled?.();
  } catch {
    /* Still missing: the read or Retry that asked is refused. */
  }
}

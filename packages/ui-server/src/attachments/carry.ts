import {
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_MAX_TOTAL_BYTES,
  type ChatAttachmentReference,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AwaitableDraftStore } from "../drafts/store.js";
import { backendReadsAttachments } from "../ws/bridge-capabilities/attachments.js";
import type { MessageAttachment } from "./context.js";
import { attachmentRoot, verifyAttachmentFile } from "./files.js";
import { FILE_ID, toAttachmentFile, type AttachmentRow } from "./store.js";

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
        "attachments" | "attachmentRef" | "attachmentUploadedBy" | "settled"
      >
    | undefined;
  refs: readonly ChatAttachmentReference[] | undefined;
  sourceSessionId: string;
  principalId: string;
  destinationBackendId: string;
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
  const checks = await Promise.all(rows.map((row) => verifyAttachmentFile(root, row)));
  const broken = rows.filter((_, index) => !checks[index]!.ok);
  if (broken.length)
    throw Error(
      `${listed(broken.map(shown))} ${broken.length === 1 ? "is" : "are"} missing or changed since ${broken.length === 1 ? "it was" : "they were"} attached. Uncheck ${broken.length === 1 ? "it" : "them"} and try again.`,
    );
  if (rows.reduce((sum, row) => sum + row.bytes, 0) > ATTACHMENT_MAX_TOTAL_BYTES)
    throw Error("The attached files are larger than one message takes. Uncheck some.");
  const refused = carriedAdmissionRefusal(
    destinationBackendId,
    rows.map((row) => ({ name: shown(row), reader: row.reader })),
  );
  if (refused) throw Error(refused);
  // No image frame travels with a carried original: the agent has its path, as for an image past the frame budget.
  return rows.map((row) => ({
    ...toAttachmentFile(row),
    ...(row.kind === "image" ? { inline: false } : {}),
  }));
}

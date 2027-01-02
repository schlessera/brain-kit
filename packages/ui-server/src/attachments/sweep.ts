import type { Logger } from "@opentelemetry/api-logs";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";
import type { AwaitableDraftStore } from "../drafts/store.js";
import {
  attachmentRoot,
  describeOrphan,
  listAttachmentDirs,
  photoSetFiles,
  pruneSheets,
  removePartial,
  separateStray,
  unlinkAttachment,
  unlinkInSet,
  unlinkKeepingSet,
} from "./files.js";
import { photoNumber, sheetNumber } from "./photo-sets.js";
import { logPoolCorrection, type NewAttachment } from "./store.js";

/** How often the sweep runs while the server is up (§6.7). */
export const ATTACHMENT_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

type SweepStore = Pick<
  AwaitableDraftStore,
  "sweepMark" | "sweepForget" | "attachmentInventory" | "photos"
>;

/**
 * Delete unreferenced originals in two steps (docs/plans/chat-attachments.md
 * §6.7). Step 1 marks, in one immediate transaction, files with no reference
 * whose window has passed; a marked file can never be bound again, so a
 * rebind that loses the race is refused instead of binding a deleted file.
 * Step 2 unlinks each marked directory and only then forgets its row. A
 * restart between the two finds the `deleting` rows again. If the reference
 * state cannot be read, nothing is deleted: the error propagates.
 *
 * A photo deleted from a set that stays leaves its file behind when it could
 * not be removed then (#6619). It holds nothing of the pool, so this tries it
 * again, by the photo's own record and one set at a time.
 */
export async function sweepAttachments(
  brainRoot: string,
  store: SweepStore,
  log?: Logger,
): Promise<string[]> {
  const marked = await store.sweepMark();
  const gone: string[] = [];
  for (const { fileId, state } of marked) {
    try {
      if (state === "deleting") await unlinkAttachment(brainRoot, fileId);
      gone.push(fileId);
    } catch (error) {
      // Left `deleting`: the next run tries again; it stays charged meanwhile.
      log?.emit({
        severityText: "WARN",
        body: "attachment original could not be removed",
        attributes: {
          "attachment.id": fileId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
  if (gone.length) await store.sweepForget(gone);
  for (const { fileId, kind, state } of store.attachmentInventory()) {
    if (kind !== "photo-set" || state !== "stored") continue;
    try {
      await removeDeletedPhotos(await attachmentRoot(brainRoot), store, fileId);
    } catch (error) {
      log?.emit({
        severityText: "WARN",
        body: "a deleted photo's file could not be removed",
        attributes: {
          "attachment.id": fileId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
  return gone;
}

/** Remove the files a set still has of its deleted photos. A number is never used twice, so none is of a new one. */
async function removeDeletedPhotos(
  root: string,
  store: Pick<AwaitableDraftStore, "photos">,
  setId: string,
): Promise<void> {
  const deleted = new Set(
    store.photos(setId).flatMap((photo) => (photo.deleted ? [photo.number] : [])),
  );
  if (deleted.size === 0) return;
  const names = await photoSetFiles(root, setId).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names)
    if (deleted.has(photoNumber(name) ?? 0)) await unlinkKeepingSet(root, setId, name);
}

type ReconcileStore = Pick<
  AwaitableDraftStore,
  | "attachmentInventory"
  | "markMissing"
  | "adoptOrphan"
  | "discardReservations"
  | "correctPoolTotal"
  | "photos"
  | "sheets"
>;

/**
 * Boot reconciliation (§6.6, §6.7): discard reservations and partial uploads
 * of earlier instances, correct a pool total that drifted, record a row whose directory is gone as `missing`,
 * and adopt a directory with no row as formerly referenced, charged, with a
 * fresh seven-day clock. Neither drift is deleted outright.
 *
 * A photo set (#6581) has a directory only while it holds photos. A file in
 * it that no photo accounts for leaves the set for a directory of its own and
 * is adopted; one whose photo was deleted is what that deletion left behind.
 * A contact sheet without a record is a leftover too (#6584): it holds nothing
 * the photos don't, so it is removed.
 */
export async function reconcileAttachments(
  brainRoot: string,
  store: ReconcileStore,
  instanceId: string,
  log?: Logger,
): Promise<{ adopted: string[]; missing: string[] }> {
  await store.discardReservations(instanceId);
  const corrected = await store.correctPoolTotal();
  if (corrected) logPoolCorrection(log, corrected, "startup");
  const { published, partials } = await listAttachmentDirs(brainRoot);
  for (const name of partials) await removePartial(brainRoot, name);
  const inventory = new Map(store.attachmentInventory().map((r) => [r.fileId, r]));
  const present = new Set(published);
  const isSet = (id: string) => inventory.get(id)?.kind === "photo-set";
  const missing = [...inventory.values()]
    .filter(({ fileId, state }) => state === "stored" && !present.has(fileId))
    .map(({ fileId }) => fileId)
    .filter((id) => !isSet(id) || store.photos(id).some((photo) => !photo.deleted));
  if (missing.length) await store.markMissing(missing);
  const adopted: string[] = [];
  const adopt = async (id: string, orphan: NewAttachment | null) => {
    if (!orphan) {
      log?.emit({
        severityText: "WARN",
        body: `an unrecognized directory under ${ATTACHMENT_DIR} was left in place`,
        attributes: { "attachment.id": id },
      });
      return;
    }
    await store.adoptOrphan(orphan);
    adopted.push(orphan.fileId);
  };
  for (const id of published) {
    const orphan = inventory.has(id) ? null : await describeOrphan(brainRoot, id).catch(() => null);
    if (!inventory.has(id)) await adopt(id, orphan);
    if (orphan ? orphan.foundPhotos : isSet(id) && inventory.get(id)!.state === "stored")
      await reconcilePhotoSet(id).catch((error) =>
        log?.emit({
          severityText: "WARN",
          body: "a photo set's directory could not be reconciled; it was left as it is",
          attributes: {
            "attachment.id": id,
            error: error instanceof Error ? error.message : String(error),
          },
        }),
      );
  }
  return { adopted, missing };

  async function reconcilePhotoSet(id: string): Promise<void> {
    const recorded = new Map(store.photos(id).map((photo) => [photo.number, photo]));
    const root = await attachmentRoot(brainRoot);
    await pruneSheets(root, id, store.sheets(id));
    for (const name of await photoSetFiles(root, id)) {
      if (sheetNumber(name) !== null) continue;
      const photo = recorded.get(photoNumber(name) ?? 0);
      if (photo?.deleted) await unlinkInSet(root, id, name);
      else if (!photo) await adopt(id, await separateStray(brainRoot, id, name).catch(() => null));
    }
  }
}

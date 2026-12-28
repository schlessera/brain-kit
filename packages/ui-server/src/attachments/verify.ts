import type { AwaitableDraftStore } from "../drafts/store.js";
import { verifyAttachmentFile } from "./files.js";
import { photoName, sheetName } from "./photo-sets.js";
import type { AttachmentRow } from "./store.js";

/** Files read from disk at once while one message's originals are checked. */
const VERIFY_CONCURRENCY = 4;

/** Numbers one refusal lists before it only counts the rest. */
const NAMED_PHOTOS = 10;

/**
 * What checking one original found. For a set `photos` names the broken photos, none when only its contact sheets
 * are; `reason` is then the first broken file's.
 */
type OriginalCheck = { ok: true } | { ok: false; reason: "missing" | "changed"; photos?: number[] };

/** Run `fn` over `items` with at most `limit` running at once. Results keep the items' order. */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Check every original against its record: size and digest, a photo set's
 * photos and contact sheets each on their own (#6581, #6584). All of them share one bounded pool, so a
 * message of many photos never opens them all at once. Answers in `rows` order.
 */
export async function verifyOriginals(
  root: string,
  store: Pick<AwaitableDraftStore, "photos" | "sheets">,
  rows: readonly AttachmentRow[],
): Promise<OriginalCheck[]> {
  const files: Array<{
    index: number;
    /** The photo's number, or "sheet", when the file is one of a set. */
    part: number | "sheet" | null;
    file: Parameters<typeof verifyAttachmentFile>[1];
  }> = [];
  rows.forEach((row, index) => {
    if (!row.photo_set) files.push({ index, part: null, file: row });
    else {
      const add = (part: number | "sheet", name: string, file: { bytes: number; sha256: string }) =>
        files.push({ index, part, file: { ...file, file_id: row.file_id, stored_name: name } });
      for (const photo of store.photos(row.file_id))
        if (!photo.deleted) add(photo.number, photoName(photo.number), photo);
      for (const sheet of store.sheets(row.file_id)) add("sheet", sheetName(sheet.number), sheet);
    }
  });
  const checks = await mapBounded(files, VERIFY_CONCURRENCY, ({ file }) =>
    verifyAttachmentFile(root, file),
  );
  const results = rows.map((): OriginalCheck => ({ ok: true }));
  files.forEach(({ index, part }, at) => {
    const check = checks[at]!;
    if (check.ok) return;
    if (part === null) results[index] = check;
    else {
      let set = results[index]!;
      if (set.ok) set = results[index] = { ...check, photos: [] };
      if (part !== "sheet") set.photos!.push(part);
    }
  });
  return results;
}

/** What of a set is broken, for the owner: its photos by number, or else its overview, and the verb for it. */
export function brokenParts(photos: readonly number[]): { what: string; verb: "is" | "are" } {
  if (!photos.length) return { what: "its overview", verb: "is" };
  return { what: photoNumbers(photos), verb: photos.length === 1 ? "is" : "are" };
}

/** "photo 7", "photos 7 and 9", or the first ten and how many more. */
export function photoNumbers(numbers: readonly number[]): string {
  if (numbers.length === 1) return `photo ${numbers[0]}`;
  const more = numbers.length - NAMED_PHOTOS;
  const listed = [
    ...numbers.slice(0, NAMED_PHOTOS).map(String),
    ...(more > 0 ? [`${more} more`] : []),
  ];
  return `photos ${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}`;
}

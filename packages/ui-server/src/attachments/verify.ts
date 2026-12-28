import type { AwaitableDraftStore } from "../drafts/store.js";
import { verifyAttachmentFile } from "./files.js";
import { photoName } from "./photo-sets.js";
import type { AttachmentRow } from "./store.js";

/** Files read from disk at once while one message's originals are checked. */
const VERIFY_CONCURRENCY = 4;

/** Numbers one refusal lists before it only counts the rest. */
const NAMED_PHOTOS = 10;

/** What checking one original found. `photos` names a set's broken ones; `reason` is then the first one's. */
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
 * photos each on their own (#6581). All of them share one bounded pool, so a
 * message of many photos never opens them all at once. Answers in `rows` order.
 */
export async function verifyOriginals(
  root: string,
  store: Pick<AwaitableDraftStore, "photos">,
  rows: readonly AttachmentRow[],
): Promise<OriginalCheck[]> {
  const files: Array<{
    index: number;
    /** The photo's number, when the file is one of a set. */
    number: number | null;
    file: Parameters<typeof verifyAttachmentFile>[1];
  }> = [];
  rows.forEach((row, index) => {
    if (!row.photo_set) files.push({ index, number: null, file: row });
    else
      for (const photo of store.photos(row.file_id))
        if (!photo.deleted)
          files.push({
            index,
            number: photo.number,
            file: { ...photo, file_id: row.file_id, stored_name: photoName(photo.number) },
          });
  });
  const checks = await mapBounded(files, VERIFY_CONCURRENCY, ({ file }) =>
    verifyAttachmentFile(root, file),
  );
  const results = rows.map((): OriginalCheck => ({ ok: true }));
  files.forEach(({ index, number }, at) => {
    const check = checks[at]!;
    if (check.ok) return;
    const before = results[index]!;
    if (number === null) results[index] = check;
    else if (before.ok) results[index] = { ...check, photos: [number] };
    else before.photos!.push(number);
  });
  return results;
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

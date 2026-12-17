/**
 * A ZIP's central directory, read without inflating anything (#5702,
 * docs/decisions/docx-reader.md). Detection runs this in the server process on
 * upload, so it parses names and sizes only, under fixed bounds; the DOCX reader
 * in the extractor child uses the same entries to find the two members it
 * inflates. Nothing here lists or extracts an archive for anyone.
 */

/** How much of a central directory either caller parses before giving up. */
export const ZIP_DIRECTORY_BOUNDS = Object.freeze({
  /** Central-directory entries; a Word document has tens, a photo-heavy one hundreds. */
  maxEntries: 4_096,
  /** Central-directory bytes parsed, names included. */
  maxDirectoryBytes: 1_048_576,
});

export interface ZipEntry {
  /** The name as the central directory records it, decoded as UTF-8. */
  name: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  size: number;
  /** Offset of the member's local header. */
  localOffset: number;
}

type ZipDirectory =
  | { ok: true; entries: ZipEntry[]; directoryOffset: number }
  /** `bounds`: the directory is past `ZIP_DIRECTORY_BOUNDS`; `zip64`: it needs ZIP64 records; `malformed`: no valid directory. */
  | { ok: false; reason: "bounds" | "zip64" | "malformed" };

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const EOCD_BYTES = 22;
const MAX_COMMENT = 0xffff;
const NAMES = new TextDecoder("utf-8");

/**
 * The central directory of `bytes`, or why there is none. Reads the end record
 * and the directory it names, and never a member's data.
 */
export function readZipDirectory(
  bytes: Uint8Array,
  bounds: { maxEntries: number; maxDirectoryBytes: number } = ZIP_DIRECTORY_BOUNDS,
): ZipDirectory {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is the last one whose comment runs exactly to the end of the file.
  let end = -1;
  for (
    let at = bytes.length - EOCD_BYTES;
    at >= Math.max(0, bytes.length - EOCD_BYTES - MAX_COMMENT);
    at--
  ) {
    if (
      view.getUint32(at, true) === EOCD &&
      at + EOCD_BYTES + view.getUint16(at + 20, true) === bytes.length
    ) {
      end = at;
      break;
    }
  }
  if (end < 0) return { ok: false, reason: "malformed" };
  const disk = view.getUint16(end + 4, true);
  const directoryDisk = view.getUint16(end + 6, true);
  const diskEntries = view.getUint16(end + 8, true);
  const count = view.getUint16(end + 10, true);
  const size = view.getUint32(end + 12, true);
  const offset = view.getUint32(end + 16, true);
  if (
    count === 0xffff ||
    size === 0xffffffff ||
    offset === 0xffffffff ||
    (end >= 20 && view.getUint32(end - 20, true) === ZIP64_LOCATOR)
  )
    return { ok: false, reason: "zip64" };
  // A multi-disk archive is not one file's document.
  if (disk !== 0 || directoryDisk !== 0 || diskEntries !== count)
    return { ok: false, reason: "malformed" };
  if (count > bounds.maxEntries || size > bounds.maxDirectoryBytes)
    return { ok: false, reason: "bounds" };
  if (offset + size > end) return { ok: false, reason: "malformed" };
  const entries: ZipEntry[] = [];
  let at = offset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > offset + size || view.getUint32(at, true) !== CENTRAL)
      return { ok: false, reason: "malformed" };
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > offset + size) return { ok: false, reason: "malformed" };
    const entry: ZipEntry = {
      name: NAMES.decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      flags: view.getUint16(at + 8, true),
      method: view.getUint16(at + 10, true),
      crc32: view.getUint32(at + 16, true),
      compressedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      localOffset: view.getUint32(at + 42, true),
    };
    if (
      entry.compressedSize === 0xffffffff ||
      entry.size === 0xffffffff ||
      entry.localOffset === 0xffffffff
    )
      return { ok: false, reason: "zip64" };
    entries.push(entry);
    at = next;
  }
  return { ok: true, entries, directoryOffset: offset };
}

/** The two names that make a ZIP a Word document: its content-type map and its main part. */
const DOCX_CONTENT_TYPES = "[Content_Types].xml";
export const DOCX_DOCUMENT = "word/document.xml";
export const DOCX_COMMENTS = "word/comments.xml";

/** A VBA project part: its presence makes a package macro-enabled (`.docm`, `.dotm`), which keeps no reader. */
const MACRO_PART = /(?:^|\/)vba(?:Project\.bin|Data\.xml)$/i;

/**
 * Whether a ZIP's central directory, within its bounds, names a Word document. Inflates nothing.
 * A macro-enabled package names the same parts plus a VBA project; it stays an archive with no reader.
 */
export function isDocxDirectory(bytes: Uint8Array): boolean {
  const directory = readZipDirectory(bytes);
  if (!directory.ok) return false;
  const names = new Set(directory.entries.map((entry) => entry.name));
  return (
    names.has(DOCX_CONTENT_TYPES) &&
    names.has(DOCX_DOCUMENT) &&
    !directory.entries.some((entry) => MACRO_PART.test(entry.name))
  );
}

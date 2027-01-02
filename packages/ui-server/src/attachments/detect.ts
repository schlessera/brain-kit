import { SaxesParser } from "saxes";
import { parseImportedTrack, summarizeTrack } from "@schlessera/brain-geo";
import {
  TRACK_MAX_FILE_BYTES,
  type AttachmentKind,
  type AttachmentReader,
  type SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import { isDocxDirectory } from "./zip-directory.js";

/**
 * Routing on stored bytes (#3153, docs/plans/chat-attachments.md §4). The MIME
 * type and file name are hints: they choose a display extension and decide
 * whether `trackRejected` is worth saying, and nothing else. Detection cannot
 * fail; the fallback is `binary`. It never claims the contents were read.
 */
interface Detection {
  kind: AttachmentKind;
  reader: AttachmentReader;
  /** The media type detection established; null leaves the client's hint. */
  mediaType: string | null;
  /** The validated track, when `kind` is `track`. */
  track?: {
    format: "gpx" | "kml" | "geojson";
    meta: Omit<SharedFileMeta, "name" | "path" | "mediaType" | "bytes"> & {
      summary: NonNullable<SharedFileMeta["summary"]>;
    };
  };
  trackRejected?: true;
}

const SIGNATURE_BYTES = 1_024;
/** An SVG's root element comes within this much of its start, after any prolog and comments. */
const SVG_ROOT_CHARS = 65_536;
export const SVG_MEDIA = "image/svg+xml";
const BMP_MEDIA = "image/bmp";
/** The most pixels a BMP may state: a browser decodes it whole, at four bytes a pixel. */
const BMP_MAX_PIXELS = 40_000_000;
const BMP_MAX_EDGE = 16_384;
const DOCX_MEDIA = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TRACK_MEDIA = {
  gpx: "application/gpx+xml",
  kml: "application/vnd.google-earth.kml+xml",
  geojson: "application/geo+json",
} as const;
const TRACK_HINT_NAME = /\.(?:gpx|kml|geojson)$/i;
const TRACK_HINT_MEDIA = new Set(Object.values(TRACK_MEDIA));

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  return bytes.length >= at + signature.length && signature.every((b, i) => bytes[at + i] === b);
}

/** A signature in the first 1,024 bytes, or null. */
function signatureOf(head: Uint8Array): { kind: AttachmentKind; mediaType: string | null } | null {
  const ascii = (text: string, at = 0) =>
    startsWith(
      head,
      [...text].map((c) => c.charCodeAt(0)),
      at,
    );
  // `%PDF-` may follow a little leading junk; readers accept it within the first KiB.
  const pdfAt = Buffer.from(head).indexOf("%PDF-");
  if (pdfAt >= 0 && pdfAt < SIGNATURE_BYTES) return { kind: "pdf", mediaType: "application/pdf" };
  if (startsWith(head, [0xff, 0xd8, 0xff])) return { kind: "image", mediaType: "image/jpeg" };
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { kind: "image", mediaType: "image/png" };
  if (ascii("GIF87a") || ascii("GIF89a")) return { kind: "image", mediaType: "image/gif" };
  if (ascii("RIFF") && ascii("WEBP", 8)) return { kind: "image", mediaType: "image/webp" };
  if (ascii("ftyp", 4)) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (["heic", "heix", "hevc", "hevx", "heim", "heis"].includes(brand))
      return { kind: "image", mediaType: "image/heic" };
    if (["mif1", "msf1", "heif"].includes(brand)) return { kind: "image", mediaType: "image/heif" };
  }
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04])) return { kind: "archive", mediaType: null };
  if (startsWith(head, [0x1f, 0x8b])) return { kind: "archive", mediaType: "application/gzip" };
  if (startsWith(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))
    return { kind: "archive", mediaType: "application/x-7z-compressed" };
  if (ascii("Rar!\u001a\u0007")) return { kind: "archive", mediaType: "application/vnd.rar" };
  return null;
}

/** A view of a BMP, or null when its headers are not one's: "BM" alone also starts ordinary text. */
function bmpHeader(bytes: Uint8Array): DataView | null {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(14, true);
  // The reserved words are zero, and the pixels start after the headers.
  return [12, 40, 52, 56, 64, 108, 124].includes(size) &&
    view.getUint32(6, true) === 0 &&
    view.getUint32(10, true) >= 14 + size
    ? view
    : null;
}

/**
 * Whether a browser can be handed this BMP: a size within bounds, and every
 * row it states present in the file. Run-length and embedded-JPEG bitmaps
 * state no row length to check, so they get no frame.
 */
function bmpFramed(view: DataView): boolean {
  const old = view.getUint32(14, true) === 12;
  if (!old && view.byteLength < 54) return false;
  const width = old ? view.getUint16(18, true) : view.getInt32(18, true);
  const height = Math.abs(old ? view.getUint16(20, true) : view.getInt32(22, true));
  const depth = view.getUint16(old ? 24 : 28, true);
  const compression = old ? 0 : view.getUint32(30, true);
  // 0 is uncompressed; 3 and 6 are uncompressed with stated colour masks.
  if (![0, 3, 6].includes(compression) || ![1, 4, 8, 16, 24, 32].includes(depth)) return false;
  if (width < 1 || height < 1 || width > BMP_MAX_EDGE || height > BMP_MAX_EDGE) return false;
  if (width * height > BMP_MAX_PIXELS) return false;
  const row = Math.ceil((width * depth) / 32) * 4;
  return view.getUint32(10, true) + row * height <= view.byteLength;
}

/** Whether the first element of an XML document is an SVG's root. It says nothing about the rest. */
function hasSvgRoot(text: string): boolean {
  if (!text.trimStart().startsWith("<")) return false;
  const parser = new SaxesParser({ xmlns: true });
  let root: boolean | undefined;
  parser.on("error", () => {});
  parser.on("opentag", (tag) => {
    root ??= tag.local === "svg" && tag.uri === "http://www.w3.org/2000/svg";
  });
  // By piece, so nothing after the root is parsed for long.
  for (let at = 0; at < SVG_ROOT_CHARS && at < text.length && root === undefined; at += 1_024)
    parser.write(text.slice(at, at + 1_024));
  return root === true;
}

/** Strict UTF-8 with no NUL and at most 1% C0 controls other than tab, CR and LF. */
export function decodeText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  let controls = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return null;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) controls++;
  }
  return controls * 100 > text.length ? null : text;
}

/**
 * Detect one stored original. `path` is the brain-relative path it is stored
 * at, which a valid track's summary names as its source.
 */
export function detectKind(
  bytes: Uint8Array,
  hints: { name: string; mediaType: string; path: string },
): Detection {
  const signature = signatureOf(bytes.subarray(0, SIGNATURE_BYTES));
  // A ZIP whose central directory names a Word document's parts (#5702). Names only, under fixed
  // bounds: nothing is inflated here, and any other ZIP stays an archive with no reader.
  if (signature?.kind === "archive" && signature.mediaType === null && isDocxDirectory(bytes))
    return { kind: "document", reader: "docx", mediaType: DOCX_MEDIA };
  if (signature) {
    const reader: AttachmentReader =
      signature.kind === "pdf"
        ? "pdf"
        : // HEIC/HEIF has no inline frame here, so it has no reader either.
          signature.kind === "image" && !signature.mediaType?.startsWith("image/hei")
          ? "image"
          : "none";
    return { kind: signature.kind, reader, mediaType: signature.mediaType };
  }
  const bmp = bmpHeader(bytes);
  if (bmp)
    return { kind: "image", reader: bmpFramed(bmp) ? "image" : "none", mediaType: BMP_MEDIA };
  const text = decodeText(bytes);
  if (text === null) return { kind: "binary", reader: "none", mediaType: null };
  if (hasSvgRoot(text)) return { kind: "image", reader: "image", mediaType: SVG_MEDIA };
  const hintedTrack =
    TRACK_HINT_NAME.test(hints.name) ||
    TRACK_HINT_MEDIA.has(hints.mediaType as (typeof TRACK_MEDIA)[keyof typeof TRACK_MEDIA]);
  if (bytes.byteLength <= TRACK_MAX_FILE_BYTES) {
    try {
      const imported = parseImportedTrack(text);
      const { geometry: _geometry, ...summary } = summarizeTrack(imported.track, {
        kind: "file",
        path: hints.path,
      });
      return {
        kind: "track",
        reader: "track",
        mediaType: TRACK_MEDIA[imported.format],
        track: {
          format: imported.format,
          meta: {
            detected: imported.format,
            summary: {
              ...summary,
              waypointCount: imported.waypointCount,
              waypointOmitted: imported.waypointOmissions.length,
            },
          },
        },
      };
    } catch {
      /* Not a track: a failed parse never forges track evidence. */
    }
  }
  return {
    kind: "text",
    reader: "text",
    mediaType: null,
    ...(hintedTrack ? { trackRejected: true as const } : {}),
  };
}

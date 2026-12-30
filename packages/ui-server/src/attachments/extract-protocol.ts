/** What the extractor parent and child exchange (#3154, #5702). Internal; never on the wire. */

import type { SvgRasterRefusal } from "@schlessera/brain-geo/internal";

/** A PDF read by page range; `format` is absent on requests made before the DOCX reader. */
export interface PdfExtractRequest {
  format?: "pdf";
  /** 1-based, inclusive. */
  startPage: number;
  endPage: number;
  /** UTF-8 bytes of `startPage`'s text already returned by an earlier call. */
  offset: number;
  /** Most UTF-8 bytes of text, page markers included, this call returns. */
  maxBytes: number;
}

/** A Word document read by byte range over its extracted text. */
export interface DocxExtractRequest {
  format: "docx";
  /** UTF-8 bytes of the extracted text already returned by an earlier call. */
  offset: number;
  /** Most UTF-8 bytes of text this call returns. */
  maxBytes: number;
}

/** An SVG drawn as one PNG for the model and the page (#3986). */
interface SvgExtractRequest {
  format: "svg";
}

/** The most bytes of PNG a drawn SVG may have. 1568 pixels a side of plain colour stay far under it. */
export const SVG_PREVIEW_MAX_BYTES = 8_000_000;

/** What a reader asks for text with. */
export type TextExtractRequest = PdfExtractRequest | DocxExtractRequest;
export type ExtractRequest = TextExtractRequest | SvgExtractRequest;

/** What an SVG request answers besides the failures every request shares. */
export type SvgExtractResponse =
  /** `png` is base64. */
  { outcome: "image"; png: string } | { outcome: "not_drawn"; reason: SvgRasterRefusal };

export type ExtractResponse =
  | {
      outcome: "text";
      pageCount: number;
      pages: [number, number];
      text: string;
      pagesWithoutText: number[];
      next?: { page: number; offset: number };
    }
  | { outcome: "out_of_range"; pageCount: number }
  | { outcome: "encrypted" }
  | {
      outcome: "document";
      text: string;
      /** The byte range of the extracted text this result covers, end exclusive. */
      bytes: [number, number];
      totalBytes: number;
    }
  /** The document's extracted text is empty. */
  | { outcome: "no_text" }
  /** The cursor's offset is not a code-point start inside this document's text. */
  | { outcome: "bad_cursor" }
  | { outcome: "malformed" }
  /** `resource_limit`: a part inflated past the DOCX reader's cap. */
  | { outcome: "failed"; reason: "error" | "resource_limit" };

/** The marker that opens each page's text, so a reader always knows where it is. */
export function pageHeader(page: number, continued: boolean): string {
  return continued ? `[page ${page}, continued]\n` : `[page ${page}]\n`;
}

/** At most `max` bytes of UTF-8, never splitting a code point. */
export function cutUtf8(bytes: Uint8Array, max: number): Uint8Array {
  if (bytes.length <= max) return bytes;
  let end = Math.max(0, max);
  // Step back over continuation bytes (10xxxxxx) to the start of a code point.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

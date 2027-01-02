/**
 * The Word (.docx) reader (#5702, docs/decisions/docx-reader.md). It runs in
 * the extractor child. Of the whole ZIP it inflates only `word/document.xml`
 * and, when present, `word/comments.xml`, each under a fixed cap checked as the
 * bytes decompress, and streams them through `saxes` without building a DOM.
 * No other member is started, listed or returned: this is a reader for one
 * document format, not archive expansion.
 *
 * The text keeps headings (`#` by `Heading1`–`Heading6`), list items (`- `)
 * and table rows (`|`-separated cells; a nested table's row is `[a; b]` inside
 * its cell). Tracked insertions stay as plain text
 * and deletions are dropped, counted on one closing line; comments come last.
 * Text boxes, headers, footers, footnotes, endnotes and link targets live in
 * other parts or are skipped, and the `mc:Fallback` copy of alternate content
 * is never read.
 */
import { Inflate } from "fflate";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { cutUtf8, type DocxExtractRequest, type ExtractResponse } from "./extract-protocol.js";
import { DOCX_COMMENTS, DOCX_DOCUMENT, readZipDirectory, type ZipEntry } from "./zip-directory.js";

/** The inflate caps. Measured against the 25 MB upload bound; a real document's XML is far below them. */
export const DOCX_BOUNDS = Object.freeze({
  /** Inflated bytes of one part. */
  maxPartBytes: 33_554_432,
  /** Inflated bytes of both parts together. */
  maxInflatedBytes: 41_943_040,
});

/**
 * Compressed bytes handed to the inflater per step. Deflate expands at most
 * about 1,032 to 1, so one step allocates at most about 520 KiB before its bytes
 * are counted against the member's recorded size.
 */
export const DOCX_PUSH_BYTES = 512;

/** A part inflated past a cap; `inflated` is every byte decompressed before the reader stopped. */
export class DocxResourceLimit extends Error {
  constructor(readonly inflated: number) {
    super("The document inflates past the reader's cap.");
    this.name = "DocxResourceLimit";
  }
}

/** Not a Word document this reader can bound: a broken, inconsistent or unsupported ZIP. */
export class DocxMalformed extends Error {
  /** `inflated`: every byte decompressed before the reader stopped, when it stopped mid-member. */
  constructor(
    reason: string,
    readonly inflated?: number,
  ) {
    super(reason);
    this.name = "DocxMalformed";
  }
}

const LOCAL = 0x04034b50;
const ENCRYPTED = 0x0001 | 0x0040;
const DATA_DESCRIPTOR = 0x0008;
const STORED = 0;
const DEFLATED = 8;

let crcTable: Uint32Array | undefined;
function crc32(crc: number, data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = ~crc;
  for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

/** The compressed bytes of one member, after checking its local header agrees with the central directory. */
function memberData(bytes: Uint8Array, entry: ZipEntry, directoryOffset: number): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = entry.localOffset;
  if (at + 30 > directoryOffset || view.getUint32(at, true) !== LOCAL)
    throw new DocxMalformed(`${entry.name} has no local header where the directory says.`);
  const flags = view.getUint16(at + 6, true);
  const method = view.getUint16(at + 8, true);
  const nameLength = view.getUint16(at + 26, true);
  const extraLength = view.getUint16(at + 28, true);
  const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLength));
  if (name !== entry.name || method !== entry.method)
    throw new DocxMalformed(`${entry.name}'s local header disagrees with the directory.`);
  if ((flags | entry.flags) & ENCRYPTED) throw new DocxMalformed(`${entry.name} is encrypted.`);
  if (method !== STORED && method !== DEFLATED)
    throw new DocxMalformed(`${entry.name} uses an unsupported compression method.`);
  // Without a data descriptor the local header repeats the sizes and checksum; with one, the
  // directory's values bound the member, and the inflated bytes are checked against them below.
  if (
    !(flags & DATA_DESCRIPTOR) &&
    (view.getUint32(at + 14, true) !== entry.crc32 ||
      view.getUint32(at + 18, true) !== entry.compressedSize ||
      view.getUint32(at + 22, true) !== entry.size)
  )
    throw new DocxMalformed(`${entry.name}'s local header disagrees with the directory.`);
  const start = at + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > directoryOffset) throw new DocxMalformed(`${entry.name} runs past its archive.`);
  if (method === STORED && entry.compressedSize !== entry.size)
    throw new DocxMalformed(`${entry.name}'s stored size disagrees with the directory.`);
  return bytes.subarray(start, end);
}

/**
 * Inflate one member into `sink`, chunk by chunk. The member's recorded size
 * bounds it: a size past the caps is refused before anything is inflated, and
 * a member that inflates past its recorded size is inconsistent and stops the
 * moment it does, at most one step later. So no member ever inflates past the
 * caps, and a bomb that understates its size costs no more than the size it
 * states. `budget` carries the bytes both parts have inflated so far.
 */
function inflateMember(
  data: Uint8Array,
  entry: ZipEntry,
  budget: { inflated: number; maxPartBytes: number; maxInflatedBytes: number },
  sink: (chunk: Uint8Array) => void,
): void {
  // A directory that admits to a size past the caps is refused before anything is inflated.
  if (entry.size > budget.maxPartBytes || budget.inflated + entry.size > budget.maxInflatedBytes)
    throw new DocxResourceLimit(budget.inflated);
  let part = 0;
  let crc = 0;
  const take = (chunk: Uint8Array) => {
    part += chunk.length;
    budget.inflated += chunk.length;
    if (part > entry.size)
      throw new DocxMalformed(`${entry.name} inflates past its recorded size.`, budget.inflated);
    crc = crc32(crc, chunk);
    sink(chunk);
  };
  if (entry.method === STORED) {
    for (let at = 0; at < data.length; at += DOCX_PUSH_BYTES)
      take(data.subarray(at, at + DOCX_PUSH_BYTES));
  } else {
    let ended = false;
    const inflater = new Inflate((chunk, final) => {
      if (chunk.length) take(chunk);
      if (final) ended = true;
    });
    try {
      for (let at = 0; at < data.length; at += DOCX_PUSH_BYTES)
        inflater.push(data.subarray(at, at + DOCX_PUSH_BYTES), at + DOCX_PUSH_BYTES >= data.length);
      if (data.length === 0) inflater.push(new Uint8Array(0), true);
    } catch (error) {
      if (error instanceof DocxResourceLimit || error instanceof DocxMalformed) throw error;
      throw new DocxMalformed(`${entry.name} does not decompress.`);
    }
    if (!ended) throw new DocxMalformed(`${entry.name} ends before its compressed stream does.`);
  }
  if (part !== entry.size || crc !== entry.crc32)
    throw new DocxMalformed(
      `${entry.name} does not match its recorded size and checksum.`,
      budget.inflated,
    );
}

const W = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
/** Elements whose content is never read: deleted and moved-away text, old formatting, text boxes, fallbacks. */
const SKIPPED = new Set(["del", "moveFrom", "pPrChange", "rPrChange", "txbxContent"]);
/** Property elements: a revision mark inside them marks formatting, not text. */
const PROPERTIES = new Set(["pPr", "rPr", "tblPr", "trPr", "tcPr", "sectPr", "tblGrid"]);
const HEADING = /^Heading([1-6])$/;
const LIST_STYLE = /^List(?:Bullet|Number)\d*$/;

interface Table {
  rows: string[];
  row: string[] | null;
  cell: string[] | null;
}

/** The text of one Word XML part; `onComment` receives each `w:comment` in comments.xml. */
class PartText {
  readonly lines: string[] = [];
  insertions = 0;
  deletions = 0;
  comments: string[] = [];
  private skip = 0;
  /** Per open `mc:AlternateContent`: whether one of its `mc:Choice` branches is already being read. */
  private alternates: boolean[] = [];
  /** Per open `mc:Choice`: whether it is skipped, because an earlier branch of its group was read. */
  private choices: boolean[] = [];
  private properties = 0;
  private inText = false;
  private paragraph: string | null = null;
  private heading = 0;
  private listed = false;
  private tables: Table[] = [];
  private comment: string[] | null = null;
  private readonly parser = new SaxesParser({ xmlns: true, position: false });
  /** Chosen from the part's first bytes: XML parts are UTF-8, or UTF-16 with a byte-order mark. */
  private decoder: TextDecoder | null = null;
  private head: Uint8Array = new Uint8Array(0);

  constructor() {
    this.parser.on("error", (error) => {
      throw new DocxMalformed(`Not well-formed XML: ${error.message}`);
    });
    this.parser.on("opentag", (tag) => this.open(tag));
    this.parser.on("closetag", (tag) => this.close(tag));
    this.parser.on("text", (text) => {
      if (this.inText && !this.skip && this.paragraph !== null) this.paragraph += text;
    });
  }

  write(chunk: Uint8Array): void {
    try {
      if (!this.decoder) {
        // The byte-order mark needs two bytes; a shorter first chunk waits for the next.
        const head = new Uint8Array(this.head.length + chunk.length);
        head.set(this.head);
        head.set(chunk, this.head.length);
        if (head.length < 2) {
          this.head = head;
          return;
        }
        this.decoder = decoderFor(head);
        chunk = head;
      }
      this.parser.write(this.decoder.decode(chunk, { stream: true }));
    } catch (error) {
      if (error instanceof DocxMalformed) throw error;
      throw new DocxMalformed("The part is not UTF-8 or UTF-16 XML.");
    }
  }

  end(): void {
    try {
      const decoder = this.decoder ?? decoderFor(this.head);
      this.parser.write(this.decoder ? decoder.decode() : decoder.decode(this.head));
      this.parser.close();
    } catch (error) {
      if (error instanceof DocxMalformed) throw error;
      throw new DocxMalformed("The part is not UTF-8 or UTF-16 XML.");
    }
  }

  private open(tag: SaxesTagNS): void {
    const name = tag.local;
    if (tag.uri === MC) {
      // Alternate content is read once: from its first `mc:Choice`, never from a later one or the fallback.
      if (name === "AlternateContent") this.alternates.push(false);
      else if (name === "Choice") {
        const skipped = this.alternates.at(-1) !== false;
        if (!skipped) this.alternates[this.alternates.length - 1] = true;
        else this.skip++;
        this.choices.push(skipped);
      } else if (name === "Fallback") this.skip++;
      return;
    }
    if (!W.has(tag.uri)) return;
    if (this.skip) {
      if (SKIPPED.has(name)) this.skip++;
      return;
    }
    if (!this.properties && (name === "ins" || name === "del")) {
      if (name === "ins") this.insertions++;
      else this.deletions++;
    }
    if (SKIPPED.has(name)) {
      this.skip++;
      return;
    }
    if (PROPERTIES.has(name)) {
      this.properties++;
      return;
    }
    if (this.properties) {
      if (this.paragraph === null) return;
      const value = valueOf(tag);
      if (name === "pStyle" && value) {
        const heading = HEADING.exec(value);
        if (heading) this.heading = Number(heading[1]);
        if (LIST_STYLE.test(value)) this.listed = true;
      } else if (name === "numId" && value && value !== "0") this.listed = true;
      return;
    }
    switch (name) {
      case "p":
        this.paragraph = "";
        this.heading = 0;
        this.listed = false;
        break;
      case "t":
        this.inText = true;
        break;
      case "tab":
        if (this.paragraph !== null) this.paragraph += "\t";
        break;
      case "br":
      case "cr":
        if (this.paragraph !== null) this.paragraph += "\n";
        break;
      case "noBreakHyphen":
        if (this.paragraph !== null) this.paragraph += "-";
        break;
      case "tbl":
        this.tables.push({ rows: [], row: null, cell: null });
        break;
      case "tr":
        if (this.tables.length) this.tables.at(-1)!.row = [];
        break;
      case "tc":
        if (this.tables.length) this.tables.at(-1)!.cell = [];
        break;
      case "comment":
        this.comment = [];
        break;
    }
  }

  private close(tag: SaxesTagNS): void {
    const name = tag.local;
    if (tag.uri === MC) {
      if (name === "AlternateContent") this.alternates.pop();
      else if (name === "Choice") {
        if (this.choices.pop()) this.skip--;
      } else if (name === "Fallback") this.skip--;
      return;
    }
    if (!W.has(tag.uri)) return;
    if (this.skip) {
      if (SKIPPED.has(name)) this.skip--;
      return;
    }
    if (PROPERTIES.has(name)) {
      this.properties--;
      return;
    }
    if (this.properties) return;
    switch (name) {
      case "t":
        this.inText = false;
        break;
      case "p": {
        const text = (this.paragraph ?? "").trim();
        this.paragraph = null;
        if (!text) break;
        const line = this.heading
          ? `${"#".repeat(this.heading)} ${text}`
          : this.listed
            ? `- ${text}`
            : text;
        this.emit(line);
        break;
      }
      case "tc": {
        const table = this.tables.at(-1);
        if (table?.cell && table.row)
          table.row.push(table.cell.join(" ").replace(/\s*\n\s*/g, " "));
        if (table) table.cell = null;
        break;
      }
      case "tr": {
        const table = this.tables.at(-1);
        if (table?.row?.length)
          table.rows.push(
            // A row of a nested table is text of the cell around it, so it has no `|` of its own (#6492).
            this.tables.length > 1
              ? `[${table.row.join("; ")}]`
              : `| ${table.row.map(cellText).join(" | ")} |`,
          );
        if (table) table.row = null;
        break;
      }
      case "tbl": {
        const table = this.tables.pop();
        for (const row of table?.rows ?? []) this.emit(row);
        break;
      }
      case "comment": {
        const text = (this.comment ?? []).join(" ").trim();
        this.comment = null;
        if (text) this.comments.push(text);
        break;
      }
    }
  }

  /** A finished line goes to the innermost open table cell, the open comment, or the document. */
  private emit(line: string): void {
    const cell = this.tables.at(-1)?.cell;
    if (cell) cell.push(line);
    else if (this.comment) this.comment.push(line);
    else this.lines.push(line);
  }
}

/** A `|` in a cell, and any backslashes right before it, escaped: only an unescaped one ends a cell. */
const cellText = (text: string): string =>
  // A whole run of backslashes is one match, so a long one is read once.
  text.replace(/\\+\|?|\|/g, (run) =>
    run.endsWith("|") ? `${run.slice(0, -1).repeat(2)}\\|` : run,
  );

/** A strict decoder for an XML part: UTF-16 when it opens with that byte-order mark, UTF-8 otherwise. */
function decoderFor(head: Uint8Array): TextDecoder {
  const encoding =
    head[0] === 0xff && head[1] === 0xfe
      ? "utf-16le"
      : head[0] === 0xfe && head[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  return new TextDecoder(encoding, { fatal: true });
}

/** `w:val` under any prefix bound to the WordprocessingML namespace. */
function valueOf(tag: SaxesTagNS): string | undefined {
  for (const attribute of Object.values(tag.attributes))
    if (attribute.local === "val" && W.has(attribute.uri)) return attribute.value;
  return undefined;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The text of a Word document, or a thrown `DocxMalformed`/`DocxResourceLimit`.
 * `hasText` is false when neither the body nor a comment carries any text.
 * `onStart` names each member as its inflation starts; tests observe it.
 */
export function docxText(
  bytes: Uint8Array,
  bounds: { maxPartBytes: number; maxInflatedBytes: number } = DOCX_BOUNDS,
  onStart?: (name: string) => void,
): { text: string; hasText: boolean } {
  const directory = readZipDirectory(bytes);
  if (!directory.ok) throw new DocxMalformed(`No readable ZIP directory (${directory.reason}).`);
  const named = (name: string) => {
    const found = directory.entries.filter((entry) => entry.name === name);
    if (found.length > 1) throw new DocxMalformed(`The archive names ${name} twice.`);
    return found[0];
  };
  const document = named(DOCX_DOCUMENT);
  if (!document) throw new DocxMalformed(`The archive has no ${DOCX_DOCUMENT}.`);
  const comments = named(DOCX_COMMENTS);
  const budget = { inflated: 0, ...bounds };
  const read = (entry: ZipEntry) => {
    const part = new PartText();
    const data = memberData(bytes, entry, directory.directoryOffset);
    onStart?.(entry.name);
    inflateMember(data, entry, budget, (chunk) => part.write(chunk));
    part.end();
    return part;
  };
  const body = read(document);
  const notes = comments ? read(comments) : null;
  const insertions = body.insertions + (notes?.insertions ?? 0);
  const deletions = body.deletions + (notes?.deletions ?? 0);
  const lines = [...body.lines];
  if (insertions || deletions)
    lines.push(
      `[tracked changes: ${plural(insertions, "insertion")}, ${plural(deletions, "deletion")}]`,
    );
  (notes?.comments ?? []).forEach((comment, index) =>
    lines.push(`[comment ${index + 1}] ${comment}`),
  );
  return {
    text: lines.join("\n"),
    hasText: body.lines.length > 0 || (notes?.comments.length ?? 0) > 0,
  };
}

/** One bounded read of a Word document's text, as the extractor child answers it. */
export function extractDocx(data: Uint8Array, request: DocxExtractRequest): ExtractResponse {
  let extracted: { text: string; hasText: boolean };
  try {
    extracted = docxText(data);
  } catch (error) {
    if (error instanceof DocxResourceLimit) return { outcome: "failed", reason: "resource_limit" };
    if (error instanceof DocxMalformed) return { outcome: "malformed" };
    return { outcome: "failed", reason: "error" };
  }
  if (!extracted.hasText) return { outcome: "no_text" };
  const text = Buffer.from(extracted.text);
  const start = request.offset;
  // A cursor starts on a code point inside this text, as every one the reader hands out does.
  if (start >= text.length || (text[start]! & 0xc0) === 0x80) return { outcome: "bad_cursor" };
  const slice = cutUtf8(text.subarray(start), request.maxBytes);
  return {
    outcome: "document",
    text: Buffer.from(slice).toString(),
    bytes: [start, start + slice.length],
    totalBytes: text.length,
  };
}

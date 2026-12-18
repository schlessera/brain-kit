/**
 * Deterministic Odysseus Word documents and ZIPs for the DOCX reader (#5702),
 * written byte by byte so no generator, binary fixture or network is needed.
 * `zip` writes a plain ZIP and can make it lie the ways a hostile one does: a
 * local header that disagrees with its central directory, a data descriptor, a
 * size the directory understates, or a ZIP64 end record.
 */
import { crc32 } from "node:zlib";
import { deflateSync } from "fflate";

export interface ZipMember {
  name: string;
  data: Uint8Array | string;
  /** 8 (deflate, the default) or 0 (stored). */
  method?: 0 | 8;
  /** Write sizes and checksum after the data instead of in the local header. */
  dataDescriptor?: boolean;
  /** A different name in the local header than in the central directory. */
  localName?: string;
  /** The uncompressed size both headers declare, instead of the real one. */
  declaredSize?: number;
  /** Bytes stored as the member's compressed data, instead of `data` compressed. */
  body?: Uint8Array;
}

const encoder = new TextEncoder();
const bytesOf = (data: Uint8Array | string) =>
  typeof data === "string" ? encoder.encode(data) : data;

function u16(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff];
}
function u32(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

/** A ZIP of `members`; `zip64` marks the end record as needing ZIP64. */
export function zip(members: ZipMember[], options: { zip64?: boolean } = {}): Uint8Array {
  const parts: number[][] = [];
  const central: number[][] = [];
  let offset = 0;
  const push = (part: number[] | Uint8Array) => {
    const array = Array.from(part);
    parts.push(array);
    offset += array.length;
  };
  for (const member of members) {
    const raw = bytesOf(member.data);
    const method = member.method ?? 8;
    const body = member.body ?? (method === 8 ? deflateSync(raw) : raw);
    const crc = crc32(raw) >>> 0;
    const size = member.declaredSize ?? raw.length;
    const name = encoder.encode(member.name);
    const localName = encoder.encode(member.localName ?? member.name);
    const flags = member.dataDescriptor ? 0x0008 : 0;
    const at = offset;
    push([
      ...u32(0x04034b50),
      ...u16(20),
      ...u16(flags),
      ...u16(method),
      ...u16(0),
      ...u16(0x21),
      ...(member.dataDescriptor
        ? [...u32(0), ...u32(0), ...u32(0)]
        : [...u32(crc), ...u32(body.length), ...u32(size)]),
      ...u16(localName.length),
      ...u16(0),
      ...localName,
    ]);
    push(body);
    if (member.dataDescriptor)
      push([...u32(0x08074b50), ...u32(crc), ...u32(body.length), ...u32(size)]);
    central.push([
      ...u32(0x02014b50),
      ...u16(20),
      ...u16(20),
      ...u16(flags),
      ...u16(method),
      ...u16(0),
      ...u16(0x21),
      ...u32(crc),
      ...u32(body.length),
      ...u32(size),
      ...u16(name.length),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(at),
      ...name,
    ]);
  }
  const directoryAt = offset;
  for (const entry of central) push(entry);
  const directorySize = offset - directoryAt;
  const count = options.zip64 ? 0xffff : members.length;
  push([
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(count),
    ...u16(count),
    ...u32(directorySize),
    ...u32(directoryAt),
    ...u16(0),
  ]);
  return new Uint8Array(parts.flat());
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';

/** A `word/document.xml` whose body is `body`. */
export function documentXml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W} ${MC}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`;
}

/** A `word/comments.xml` with one comment per entry. */
export function commentsXml(comments: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments ${W}>${comments
    .map(
      (text, id) =>
        `<w:comment w:id="${id}" w:author="Eurycleia"><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:comment>`,
    )
    .join("")}</w:comments>`;
}

const p = (text: string, properties = "") =>
  `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const listItem = (text: string) =>
  p(text, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
const cell = (inner: string) =>
  `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${inner}</w:tc>`;

/** Penelope's loom ledger: a heading, prose with one tracked insertion and one deletion, a list, a table and a comment. */
export const LEDGER_BODY = [
  p("Penelope's loom ledger", '<w:pStyle w:val="Heading1"/>'),
  `<w:p><w:pPr><w:rPr><w:ins w:id="9" w:author="Penelope" w:date="2026-07-12T08:00:00Z"/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">Woven by day, </w:t></w:r><w:ins w:id="1" w:author="Penelope" w:date="2026-07-12T08:00:00Z"><w:r><w:t>unravelled by night</w:t></w:r></w:ins><w:del w:id="2" w:author="Penelope" w:date="2026-07-12T08:00:00Z"><w:r><w:delText>finished at last</w:delText></w:r></w:del><w:r><w:t>.</w:t></w:r></w:p>`,
  listItem("Laertes' shroud"),
  listItem("Three years of thread"),
  `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid><w:tr>${cell(p("Day"))}${cell(p("Work"))}</w:tr><w:tr>${cell(p("Day 1"))}${cell(`<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Wove the border</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>`)}</w:tr></w:tbl>`,
  p("The suitors wait."),
].join("");

export const LEDGER_TEXT = [
  "# Penelope's loom ledger",
  "Woven by day, unravelled by night.",
  "- Laertes' shroud",
  "- Three years of thread",
  "| Day | Work |",
  "| Day 1 | Wove the border |",
  "The suitors wait.",
  "[tracked changes: 1 insertion, 1 deletion]",
  "[comment 1] Do not let the suitors see this.",
].join("\n");
export const LEDGER_DELETED = "finished at last";

/** A Word document's members: the content-type map, the main part and, when given, comments, then `extra`. */
export function docxMembers(
  body: string,
  options: { comments?: string[]; extra?: ZipMember[]; document?: Partial<ZipMember> } = {},
): ZipMember[] {
  return [
    { name: "[Content_Types].xml", data: CONTENT_TYPES },
    { name: "word/document.xml", data: documentXml(body), ...options.document },
    ...(options.comments
      ? [{ name: "word/comments.xml", data: commentsXml(options.comments) }]
      : []),
    ...(options.extra ?? []),
  ];
}

/** Penelope's loom ledger as a .docx. */
export function loomLedgerDocx(): Uint8Array {
  return zip(docxMembers(LEDGER_BODY, { comments: ["Do not let the suitors see this."] }));
}

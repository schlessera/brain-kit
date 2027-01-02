import { expect, test } from "bun:test";
import {
  DOCX_BOUNDS,
  DOCX_PUSH_BYTES,
  DocxMalformed,
  DocxResourceLimit,
  docxText,
  extractDocx,
} from "../src/attachments/docx";
import {
  documentXml,
  docxMembers,
  LEDGER_BODY,
  LEDGER_DELETED,
  LEDGER_TEXT,
  loomLedgerDocx,
  zip,
} from "./helpers/odysseus-docx";

// The Word reader the extractor child runs (#5702, docs/decisions/docx-reader.md):
// two named members inflated under caps, streamed through saxes, and every
// other member left alone. Odysseus fixtures written byte by byte.

/** The most one inflate step can produce past a cap: deflate expands at most about 1,032 to 1. */
const ONE_STEP = DOCX_PUSH_BYTES * 1_032;
const caught = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
};

test("the ledger reads as headings, prose, list items, table rows, the tracked-change count and comments, in order", () => {
  const { text, hasText } = docxText(loomLedgerDocx());
  expect(text, "DOCX_LEDGER_TEXT").toBe(LEDGER_TEXT);
  expect(hasText).toBe(true);
  expect(text).not.toContain(LEDGER_DELETED);
  // A paragraph-mark revision inside run properties is formatting, not an insertion.
  expect(text).toContain("[tracked changes: 1 insertion, 1 deletion]");
});

test("alternate content is read once, and text boxes, other parts and link targets are not read", () => {
  const body = [
    `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><w:txbxContent><w:p><w:r><w:t>Text box: the bow of Odysseus</w:t></w:r></w:p></w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:t>Fallback copy</w:t></w:pict></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>Twelve axes in a row.</w:t></w:r></w:p>`,
    `<w:p><w:r><w:t>Ithaca, </w:t></w:r><w:moveFrom w:id="3" w:author="Penelope"><w:r><w:t>moved away</w:t></w:r></w:moveFrom><w:hyperlink r:id="rId9" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:r><w:t>the harbour chart</w:t></w:r></w:hyperlink></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="Heading3"/></w:pPr><w:r><w:t>Suitors</w:t></w:r><w:r><w:tab/><w:t>108</w:t></w:r><w:r><w:br/><w:t>and counting</w:t></w:r></w:p>`,
  ].join("");
  const ledger = zip(
    docxMembers(body, {
      extra: [
        {
          name: "word/header1.xml",
          data: "<w:hdr><w:p><w:r><w:t>Header text</w:t></w:r></w:p></w:hdr>",
        },
        { name: "word/footnotes.xml", data: "<w:footnotes><w:t>Footnote text</w:t></w:footnotes>" },
        {
          name: "word/_rels/document.xml.rels",
          data: '<Relationships><Relationship Id="rId9" Target="https://example.invalid/chart"/></Relationships>',
        },
      ],
    }),
  );
  expect(docxText(ledger).text, "DOCX_UNREAD_CONTENT").toBe(
    "Twelve axes in a row.\nIthaca, the harbour chart\n### Suitors\t108\nand counting",
  );
  // Two choices and a fallback: only the first choice is read, once (nested groups keep their own state).
  const choices = zip(
    docxMembers(
      `<w:p><mc:AlternateContent><mc:Choice Requires="wps"><w:r><w:t>Bow</w:t></w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:r><w:t>string</w:t></w:r></mc:Choice><mc:Choice Requires="wpg"><w:r><w:t>Twice</w:t></w:r></mc:Choice></mc:AlternateContent></mc:Choice><mc:Choice Requires="wpg"><w:r><w:t>Arrow</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>Quiver</w:t></w:r></mc:Fallback></mc:AlternateContent><w:r><w:t> drawn.</w:t></w:r></w:p>`,
    ),
  );
  expect(docxText(choices).text, "DOCX_FIRST_CHOICE_ONLY").toBe("Bowstring drawn.");
});

test("a part past the cap is refused before inflating, and one that outgrows its recorded size stops within one step", () => {
  const bounds = { maxPartBytes: 1_048_576, maxInflatedBytes: 2_097_152 };
  const shroud = `<w:p><w:r><w:t>${"warp and weft ".repeat(600_000)}</w:t></w:r></w:p>`;
  // A directory that admits to a size past the cap is refused before anything is inflated.
  const bomb = zip(docxMembers(shroud));
  expect(bomb.length).toBeLessThan(100_000);
  const refused = caught(() => docxText(bomb, bounds));
  expect(refused, "DOCX_INFLATE_CAP").toBeInstanceOf(DocxResourceLimit);
  expect((refused as DocxResourceLimit).inflated).toBe(0);
  // A directory that understates the size: the member is inconsistent the moment it outgrows it,
  // so the bomb costs no more than the size it states, and never reaches the cap.
  const understated = zip(docxMembers(shroud, { document: { declaredSize: 4_096 } }));
  const stopped = caught(() => docxText(understated, bounds));
  expect(stopped).toBeInstanceOf(DocxMalformed);
  expect((stopped as DocxMalformed).inflated).toBeGreaterThan(4_096);
  expect((stopped as DocxMalformed).inflated, "DOCX_RECORDED_SIZE_BOUND").toBeLessThanOrEqual(
    4_096 + ONE_STEP,
  );
  // Both parts together share the second cap.
  const notes = Array.from({ length: 10 }, () => "pull the thread ".repeat(4_000));
  const shared = zip(
    docxMembers(`<w:p><w:r><w:t>${"loom ".repeat(200_000)}</w:t></w:r></w:p>`, { comments: notes }),
  );
  expect(
    caught(() => docxText(shared, { maxPartBytes: 1_048_576, maxInflatedBytes: 1_500_000 })),
  ).toBeInstanceOf(DocxResourceLimit);
  expect(docxText(shared, bounds).hasText).toBe(true);
  expect(DOCX_BOUNDS).toEqual({ maxPartBytes: 33_554_432, maxInflatedBytes: 41_943_040 });
});

test("no member other than the main part and its comments is ever started", () => {
  // A large media member that would trip the cap if it were inflated, and a broken one that would fail.
  const loot = new Uint8Array(20_000_000);
  const ledger = zip(
    docxMembers(LEDGER_BODY, {
      comments: ["Do not let the suitors see this."],
      extra: [
        { name: "word/media/image1.png", data: loot },
        { name: "word/media/broken.bin", data: "x", body: new Uint8Array([0xff, 0xff, 0xff]) },
        { name: "word/header1.xml", data: "<w:hdr/>" },
      ],
    }),
  );
  const started: string[] = [];
  let text: string | undefined;
  const error = caught(() => {
    text = docxText(ledger, { maxPartBytes: 1_048_576, maxInflatedBytes: 2_097_152 }, (name) =>
      started.push(name),
    ).text;
  });
  expect(started, "DOCX_ONLY_NAMED_MEMBERS").toEqual(["word/document.xml", "word/comments.xml"]);
  expect(error).toBeNull();
  expect(text).toBe(LEDGER_TEXT);
});

test("a nested table and a literal | stay inside their own cell (#6492)", () => {
  const cell = (...content: string[]) => `<w:tc><w:tcPr/>${content.join("")}</w:tc>`;
  const says = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const table = (...rows: string[][]) =>
    `<w:tbl>${rows.map((cells) => `<w:tr>${cells.join("")}</w:tr>`).join("")}</w:tbl>`;
  const read = (body: string) => docxText(zip(docxMembers(body))).text;
  /** The cells of a row, as a reader splits it: at each `|` that is not escaped. */
  const cells = (row: string) =>
    row
      .replace(/^\| | \|$/g, "")
      .split(/(?<!\\)(?:\\\\)*\|/)
      .map((text) => text.trim());

  const inner = table([cell(says("in1")), cell(says("in2"))]);
  const nested = read(table([cell(says("outer"), inner, says("")), cell(says("B"))]));
  expect(cells(nested), "NESTED_ROW_HAS_TWO_CELLS").toHaveLength(2);
  expect(nested).toBe("| outer [in1; in2] | B |");

  const literal = read(table([cell(says("oars | sails")), cell(says("C:\\ship\\|mast"))]));
  expect(literal, "LITERAL_PIPE_ESCAPED").toBe("| oars \\| sails | C:\\ship\\\\\\|mast |");
  expect(cells(literal)).toHaveLength(2);

  // Two levels down, with two rows, and the table after it is an ordinary one again.
  const deep = table([cell(inner)], [cell(says("last | row"))]);
  expect(read(table([cell(deep), cell(says("B"))]) + table([cell(says("next"))]))).toBe(
    "| [[in1; in2]] [last \\| row] | B |\n| next |",
  );
  // Outside a table a | is text.
  expect(read(says("either | or"))).toBe("either | or");
});

test("a part written in UTF-16 with its byte-order mark is read like a UTF-8 one", () => {
  const xml = documentXml(LEDGER_BODY).replace('encoding="UTF-8"', 'encoding="UTF-16"');
  const le = new Uint8Array(Buffer.from(`\ufeff${xml}`, "utf16le"));
  const be = new Uint8Array(le.length);
  for (let i = 0; i < le.length; i += 2) [be[i], be[i + 1]] = [le[i + 1]!, le[i]!];
  const members = (data: Uint8Array) =>
    docxMembers(LEDGER_BODY, { comments: ["Do not let the suitors see this."] }).map((m) =>
      m.name === "word/document.xml" ? { ...m, data } : m,
    );
  expect(docxText(zip(members(le))).text, "DOCX_UTF16LE").toBe(LEDGER_TEXT);
  expect(docxText(zip(members(be))).text, "DOCX_UTF16BE").toBe(LEDGER_TEXT);
  // A lone surrogate is not UTF-16 text.
  const broken = new Uint8Array([
    ...le.subarray(0, 40),
    0x00,
    0xd8,
    0x41,
    0x00,
    ...le.subarray(40),
  ]);
  expect(caught(() => docxText(zip(members(broken))))).toBeInstanceOf(DocxMalformed);
});

test("broken, inconsistent and unsupported archives are malformed", () => {
  const malformed = (bytes: Uint8Array) => caught(() => docxText(bytes));
  const ledger = loomLedgerDocx();
  expect(malformed(ledger.subarray(0, ledger.length - 30)), "DOCX_TRUNCATED").toBeInstanceOf(
    DocxMalformed,
  );
  expect(malformed(ledger.subarray(0, 400))).toBeInstanceOf(DocxMalformed);
  // The local header names another member than the central directory does.
  expect(
    malformed(zip(docxMembers(LEDGER_BODY, { document: { localName: "word/documenX.xml" } }))),
    "DOCX_LOCAL_HEADER_MISMATCH",
  ).toBeInstanceOf(DocxMalformed);
  // Both headers agree on a size the data does not have.
  expect(
    malformed(zip(docxMembers(LEDGER_BODY, { document: { declaredSize: 12 } }))),
  ).toBeInstanceOf(DocxMalformed);
  // Data that does not inflate, and data that inflates to something else than its checksum says.
  expect(
    malformed(
      zip(docxMembers(LEDGER_BODY, { document: { body: new Uint8Array([0xff, 0xfe, 0xfd]) } })),
    ),
  ).toBeInstanceOf(DocxMalformed);
  expect(malformed(zip(docxMembers(LEDGER_BODY), { zip64: true })), "DOCX_ZIP64").toBeInstanceOf(
    DocxMalformed,
  );
  expect(malformed(zip(docxMembers("<w:p><w:r><w:t>unclosed</w:r></w:p>")))).toBeInstanceOf(
    DocxMalformed,
  );
  expect(
    malformed(zip(docxMembers(LEDGER_BODY).filter((m) => m.name !== "word/document.xml"))),
  ).toBeInstanceOf(DocxMalformed);
  const twice = docxMembers(LEDGER_BODY);
  expect(malformed(zip([...twice, twice[1]!]))).toBeInstanceOf(DocxMalformed);
  // A member written with a data descriptor is bounded by the directory's sizes and checked against them.
  expect(
    docxText(
      zip(
        docxMembers(LEDGER_BODY, {
          comments: ["Do not let the suitors see this."],
          document: { dataDescriptor: true },
        }),
      ),
    ).text,
    "DOCX_DATA_DESCRIPTOR",
  ).toBe(LEDGER_TEXT);
  expect(
    malformed(
      zip(docxMembers(LEDGER_BODY, { document: { dataDescriptor: true, declaredSize: 40 } })),
    ),
  ).toBeInstanceOf(DocxMalformed);
});

test("extraction answers a byte range of the text on code-point boundaries", () => {
  const ledger = loomLedgerDocx();
  const whole = Buffer.byteLength(LEDGER_TEXT);
  expect(extractDocx(ledger, { format: "docx", offset: 0, maxBytes: 1_000_000 })).toEqual({
    outcome: "document",
    text: LEDGER_TEXT,
    bytes: [0, whole],
    totalBytes: whole,
  });
  const greek = zip(docxMembers(`<w:p><w:r><w:t>${"Ὀδυσσεύς ".repeat(50)}</w:t></w:r></w:p>`));
  const first = extractDocx(greek, { format: "docx", offset: 0, maxBytes: 7 });
  expect(first).toMatchObject({ outcome: "document", text: "Ὀδυ", bytes: [0, 7] });
  expect(extractDocx(greek, { format: "docx", offset: 8, maxBytes: 7 })).toEqual({
    outcome: "bad_cursor",
  });
  expect(extractDocx(greek, { format: "docx", offset: 10_000, maxBytes: 7 })).toEqual({
    outcome: "bad_cursor",
  });
  expect(
    extractDocx(zip(docxMembers("<w:p><w:r><w:delText>gone</w:delText></w:r></w:p>")), {
      format: "docx",
      offset: 0,
      maxBytes: 100,
    }),
  ).toEqual({ outcome: "no_text" });
  expect(
    extractDocx(ledger.subarray(0, 100), { format: "docx", offset: 0, maxBytes: 100 }),
  ).toEqual({
    outcome: "malformed",
  });
});

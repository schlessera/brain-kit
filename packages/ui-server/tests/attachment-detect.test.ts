import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeText, detectKind } from "../src/attachments/detect";
import { docxText } from "../src/attachments/docx";
import { ZIP_DIRECTORY_BOUNDS } from "../src/attachments/zip-directory";
import { docxMembers, LEDGER_BODY, loomLedgerDocx, zip } from "./helpers/odysseus-docx";
import { deckBmp } from "./helpers/odysseus-bmp";

// Routing on stored bytes (#3153, docs/plans/chat-attachments.md §4). Names and
// MIME types are hints; the bytes decide. Odysseus fixtures only.

const PDF = readFileSync(
  join(import.meta.dir, "../../core/fixtures/corpus/studies/star-chart.pdf"),
);
const GPX =
  '<gpx version="1.1"><trk><trkseg><trkpt lat="38.2" lon="20.7"/><trkpt lat="38.2" lon="20.701"/></trkseg></trk></gpx>';
const GEOJSON = JSON.stringify({
  type: "Feature",
  properties: {},
  geometry: {
    type: "LineString",
    coordinates: [
      [20.7, 38.2],
      [20.71, 38.21],
    ],
  },
});
const at = (name: string, mediaType = "application/octet-stream") => ({
  name,
  mediaType,
  path: `.brain-ui/attachments/00000000-0000-4000-8000-000000000000/${name}`,
});
const bytes = (text: string) => new TextEncoder().encode(text);

test("signatures beat names and MIME hints", () => {
  expect(detectKind(PDF, at("ithaca-permit.pdf", "application/pdf"))).toMatchObject({
    kind: "pdf",
    reader: "pdf",
    mediaType: "application/pdf",
  });
  expect(detectKind(PDF, at("notes.txt"))).toMatchObject({ kind: "pdf", reader: "pdf" });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  expect(detectKind(png, at("harbour.txt", "text/plain"))).toMatchObject({
    kind: "image",
    reader: "image",
    mediaType: "image/png",
  });
  const heic = new Uint8Array([0, 0, 0, 24, ...bytes("ftypheic"), 0, 0, 0, 0]);
  expect(detectKind(heic, at("harbour.heic"))).toMatchObject({
    kind: "image",
    reader: "none",
    mediaType: "image/heic",
  });
  expect(
    detectKind(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]), at("charts.kmz")),
  ).toMatchObject({ kind: "archive", reader: "none" });
  expect(detectKind(new Uint8Array([0x1f, 0x8b, 8, 0]), at("charts.tar.gz"))).toMatchObject({
    kind: "archive",
    reader: "none",
  });
});

test("text is decided by strict UTF-8, whatever the MIME claims", () => {
  expect(
    detectKind(bytes("Eurylochus, Perimedes, Elpenor\n"), at("crew-list.txt", "image/png")),
  ).toMatchObject({ kind: "text", reader: "text", mediaType: null });
  expect(detectKind(bytes("day 1: left Troy\n"), at("voyage.log"))).toMatchObject({
    kind: "text",
    reader: "text",
  });
  // Ordinary JSON stays generic text: only the track parser makes a track.
  expect(
    detectKind(bytes('{"crew": 44, "ship": "black"}'), at("manifest.json", "application/json")),
  ).toMatchObject({ kind: "text" });
  expect(detectKind(bytes("a\u0000b"), at("blob.bin"))).toMatchObject({
    kind: "binary",
    reader: "none",
  });
  expect(
    detectKind(new Uint8Array([0xc3, 0x28, 0x41]), at("sirens.m4a", "audio/mp4")),
  ).toMatchObject({ kind: "binary", reader: "none" });
  expect(decodeText(bytes("\u0001".repeat(3) + "x".repeat(97)))).toBeNull();
  expect(decodeText(bytes("\u0001" + "x".repeat(199)))).toBe("\u0001" + "x".repeat(199));
});

test("valid tracks keep the shared parser's evidence; a failed parse never forges one", () => {
  const gpx = detectKind(bytes(GPX), at("dock-walk.gpx"));
  expect(gpx).toMatchObject({ kind: "track", reader: "track", mediaType: "application/gpx+xml" });
  expect(gpx.track!.meta.detected).toBe("gpx");
  expect(gpx.track!.meta.summary.source.path).toBe(at("dock-walk.gpx").path);
  expect(gpx.track!.meta.summary.measurements.distance.value!).toBeGreaterThan(50);
  expect(detectKind(bytes(GEOJSON), at("dock-walk.json"))).toMatchObject({
    kind: "track",
    mediaType: "application/geo+json",
  });
  // A name or MIME that says track grants nothing; the text stays readable.
  expect(detectKind(bytes("<kml>not a track</kml>"), at("harbour.kml"))).toEqual({
    kind: "text",
    reader: "text",
    mediaType: null,
    trackRejected: true,
  });
  expect(
    detectKind(
      bytes("<kml>not a track</kml>"),
      at("harbour.txt", "application/vnd.google-earth.kml+xml"),
    ),
  ).toMatchObject({ trackRejected: true });
  expect(detectKind(bytes("plain"), at("plain.txt"))).not.toHaveProperty("trackRejected");
});

const WORD = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

test("a ZIP whose directory names a Word document's parts is a document; any other ZIP stays an archive", () => {
  expect(detectKind(loomLedgerDocx(), at("loom-ledger.docx", WORD)), "DETECT_DOCX").toEqual({
    kind: "document",
    reader: "docx",
    mediaType: WORD,
  });
  // The name is a hint only: the same bytes under another name are still a document.
  expect(detectKind(loomLedgerDocx(), at("ledger.bin"))).toMatchObject({ kind: "document" });
  const charts = zip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "charts/ithaca.kml", data: "<kml/>" },
  ]);
  expect(detectKind(charts, at("charts.zip")), "DETECT_ZIP_WITHOUT_DOCUMENT").toEqual({
    kind: "archive",
    reader: "none",
    mediaType: null,
  });
  expect(detectKind(charts, at("loom-ledger.docx", WORD)), "DETECT_DOCX_NAMED_ZIP").toEqual({
    kind: "archive",
    reader: "none",
    mediaType: null,
  });
  // Both names are required: a main part without the content-type map is not a Word document.
  const bare = zip(docxMembers(LEDGER_BODY).filter((m) => m.name !== "[Content_Types].xml"));
  expect(detectKind(bare, at("loom-ledger.docx"))).toMatchObject({ kind: "archive" });
  // A macro-enabled package (.docm, .dotm) names the same parts plus a VBA project; it keeps no reader.
  for (const name of ["word/vbaProject.bin", "word/vbaData.xml", "word/VBAPROJECT.BIN"])
    expect(
      detectKind(
        zip(docxMembers(LEDGER_BODY, { extra: [{ name, data: "Attribute VB_Name" }] })),
        at("loom-ledger.docm", "application/vnd.ms-word.document.macroEnabled.12"),
      ),
      `DETECT_MACRO_ENABLED ${name}`,
    ).toEqual({ kind: "archive", reader: "none", mediaType: null });
  // A ZIP64 directory is not parsed; neither is a ZIP with no end record.
  expect(detectKind(zip(docxMembers(LEDGER_BODY), { zip64: true }), at("big.docx"))).toMatchObject({
    kind: "archive",
    reader: "none",
  });
  expect(detectKind(loomLedgerDocx().subarray(0, 200), at("torn.docx"))).toMatchObject({
    kind: "archive",
    reader: "none",
  });
});

test("detection reads central-directory names only and inflates no member", () => {
  // Every member's data is garbage that cannot inflate; only the directory names are real.
  const garbage = new Uint8Array(64).fill(0xff);
  const ledger = zip(docxMembers(LEDGER_BODY).map((member) => ({ ...member, body: garbage })));
  expect(() => docxText(ledger), "the members really cannot be inflated").toThrow();
  expect(detectKind(ledger, at("loom-ledger.docx")), "DETECT_NO_INFLATE").toMatchObject({
    kind: "document",
    reader: "docx",
  });
});

test("a directory past the entry bound stays an archive", () => {
  const filler = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `word/media/thread-${i}.txt`,
      data: "",
      method: 0 as const,
    }));
  const within = zip(
    docxMembers(LEDGER_BODY, { extra: filler(ZIP_DIRECTORY_BOUNDS.maxEntries - 2) }),
  );
  expect(detectKind(within, at("loom-ledger.docx"))).toMatchObject({ kind: "document" });
  const past = zip(
    docxMembers(LEDGER_BODY, { extra: filler(ZIP_DIRECTORY_BOUNDS.maxEntries - 1) }),
  );
  expect(detectKind(past, at("loom-ledger.docx")), "DETECT_ENTRY_BOUND").toEqual({
    kind: "archive",
    reader: "none",
    mediaType: null,
  });
});

test("a directory past the byte bound stays an archive", () => {
  const longName = (i: number) =>
    `word/media/${String(i).padStart(4, "0")}-${"loom".repeat(15_000)}.txt`;
  const entries = Math.ceil(ZIP_DIRECTORY_BOUNDS.maxDirectoryBytes / 60_000);
  const past = zip(
    docxMembers(LEDGER_BODY, {
      extra: Array.from({ length: entries }, (_, i) => ({
        name: longName(i),
        data: "",
        method: 0 as const,
      })),
    }),
  );
  expect(detectKind(past, at("loom-ledger.docx")), "DETECT_BYTE_BOUND").toEqual({
    kind: "archive",
    reader: "none",
    mediaType: null,
  });
  const within = zip(
    docxMembers(LEDGER_BODY, {
      extra: Array.from({ length: entries - 2 }, (_, i) => ({
        name: longName(i),
        data: "",
        method: 0 as const,
      })),
    }),
  );
  expect(detectKind(within, at("loom-ledger.docx"))).toMatchObject({ kind: "document" });
});

test("an SVG is one by its root element, and a BMP by its headers (#3986)", () => {
  const svg = { kind: "image", reader: "image", mediaType: "image/svg+xml" };
  const root = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0H9"/></svg>';
  for (const [text, name] of [
    [root, "mast.txt"],
    [`\ufeff<?xml version="1.0"?>\n<!-- Ithaca -->\n<!DOCTYPE svg>\n${root}`, "mast.svg"],
    ['<s:svg xmlns:s="http://www.w3.org/2000/svg"/>', "mast"],
  ] as const)
    expect(detectKind(bytes(text), at(name)), "DETECT_SVG_ROOT").toMatchObject(svg);
  for (const text of [
    "<svg><path/></svg>",
    '<svg xmlns="https://ithaca.example/ns"/>',
    `<html xmlns="http://www.w3.org/1999/xhtml">${root}</html>`,
    `Here is the mast: ${root}`,
    "the mast",
  ])
    expect(
      detectKind(bytes(text), at("mast.svg", "image/svg+xml")),
      "DETECT_SVG_NOT",
    ).toMatchObject({ kind: "text", reader: "text", mediaType: null });
  expect(detectKind(bytes(GPX), at("mast.svg"))).toMatchObject({ kind: "track" });

  const bmp = (reader: string) => ({ kind: "image", reader, mediaType: "image/bmp" });
  expect(detectKind(deckBmp(), at("deck.txt"))).toMatchObject(bmp("image"));
  expect(detectKind(deckBmp({ height: -48, depth: 1 }), at("deck"))).toMatchObject(bmp("image"));
  for (const [why, broken] of Object.entries({
    truncated: deckBmp({ pixels: 64 * 3 * 48 - 1 }),
    edge: deckBmp({ width: 16_385, height: 1, depth: 1 }),
    pixels: deckBmp({ width: 8_000, height: 5_001, depth: 1 }),
    "run-length": deckBmp({ depth: 8, compression: 1 }),
    empty: deckBmp({ width: 0 }),
  }))
    expect(detectKind(broken, at("deck.bmp")), `DETECT_BMP_UNFRAMED ${why}`).toMatchObject(
      bmp("none"),
    );
  expect(detectKind(bytes("BM is how the crew signs."), at("crew.bmp"))).toMatchObject({
    kind: "text",
  });
});

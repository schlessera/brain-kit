/** The capture time a photo carries. The pictures themselves: photo-reduce-runtime.test.ts. */
import { expect, test } from "bun:test";
import { readCaptureTime } from "../src/lib/photo-reduce.js";
import { withExif } from "./fixtures/exif.js";

/** A start and an end marker, with a JFIF segment between them as cameras and browsers write it. */
const JPEG = Uint8Array.from([
  ...[0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0],
  ...[0xff, 0xd9],
]);
const TAKEN = "2026:07:12 18:30:05";
const dated = withExif(JPEG, { taken: TAKEN, zone: "+03:00", camera: "Argo", orientation: 6 });
/** The JFIF segment first, then the EXIF one. */
const jfifFirst = Uint8Array.from([
  ...JPEG.subarray(0, 20),
  ...dated.subarray(2, dated.length - JPEG.length + 2),
  ...JPEG.subarray(20),
]);
const littleEndian = withExif(JPEG, { taken: TAKEN, zone: "+03:00", littleEndian: true });

test.each([
  ["big-endian EXIF", dated, "2026-07-12T15:30:05.000Z"],
  ["little-endian EXIF", littleEndian, "2026-07-12T15:30:05.000Z"],
  [
    "a zone west of Greenwich",
    withExif(JPEG, { taken: TAKEN, zone: "-04:30" }),
    "2026-07-12T23:00:05.000Z",
  ],
  ["EXIF behind another segment", jfifFirst, "2026-07-12T15:30:05.000Z"],
])("the capture time is read from %s", async (_name, photo, expected) => {
  expect(new Date((await readCaptureTime(new Blob([photo])))!).toISOString()).toBe(expected);
});

test.each([
  ["no EXIF", JPEG],
  ["EXIF without a time", withExif(JPEG, { camera: "Argo", orientation: 1 })],
  ["a clock that was never set", withExif(JPEG, { taken: "0000:00:00 00:00:00" })],
  ["a time that is not one", withExif(JPEG, { taken: "at dawn, off Ithaca" })],
  ["EXIF that breaks off", dated.subarray(0, 60)],
  ["a segment that points past the end", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff])],
  ["no segment where one belongs", Uint8Array.from([0xff, 0xd8, ...new Uint8Array(200)])],
  ["another kind of file", new TextEncoder().encode("\x89PNG\r\n\x1a\n and what follows")],
  ["an empty file", new Uint8Array()],
])("a photo with %s has no capture time", async (_name, photo) => {
  expect(await readCaptureTime(new Blob([photo as Uint8Array<ArrayBuffer>]))).toBeNull();
});

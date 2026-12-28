/** Builds and reads the EXIF block of a JPEG, for the photo reducer's tests (#6582). */

export interface ExifFields {
  orientation?: number;
  /** "2026:07:12 18:30:05" */
  taken?: string;
  /** "+03:00" */
  zone?: string;
  camera?: string;
  /** Degrees north and east. */
  position?: [latitude: number, longitude: number];
  littleEndian?: boolean;
}

type Entry = { tag: number; type: 2 | 3 | 4 | 5; count: number; value: number | Uint8Array };

const ascii = (text: string) => new TextEncoder().encode(`${text}\0`);
const textEntry = (tag: number, text: string): Entry => ({
  tag,
  type: 2,
  count: text.length + 1,
  value: ascii(text),
});

/** The bytes after "Exif\0\0": a TIFF header, the main directory, then the EXIF and GPS ones. */
function tiff(fields: ExifFields): Uint8Array {
  const little = fields.littleEndian ?? false;
  const bytes = new Uint8Array(2048);
  const view = new DataView(bytes.buffer);
  bytes.set(ascii(little ? "II" : "MM").slice(0, 2));
  view.setUint16(2, 42, little);
  view.setUint32(4, 8, little);
  let end = 8;
  const write = (entries: Entry[]) => {
    const start = end;
    end += 2 + entries.length * 12 + 4;
    view.setUint16(start, entries.length, little);
    entries.forEach(({ tag, type, count, value }, i) => {
      const at = start + 2 + i * 12;
      view.setUint16(at, tag, little);
      view.setUint16(at + 2, type, little);
      view.setUint32(at + 4, count, little);
      if (typeof value === "number") {
        if (type === 3) view.setUint16(at + 8, value, little);
        else view.setUint32(at + 8, value, little);
      } else if (value.length <= 4) bytes.set(value, at + 8);
      else {
        view.setUint32(at + 8, end, little);
        bytes.set(value, end);
        end += value.length + (value.length % 2);
      }
    });
    return start;
  };
  const degrees = (value: number) => {
    const parts = new Uint8Array(24);
    const numbers = new DataView(parts.buffer);
    [Math.floor(value), Math.floor((value % 1) * 60), 0].forEach((part, i) => {
      numbers.setUint32(i * 8, part, little);
      numbers.setUint32(i * 8 + 4, 1, little);
    });
    return parts;
  };

  const main: Entry[] = [];
  if (fields.camera) main.push(textEntry(0x010f, fields.camera));
  if (fields.orientation)
    main.push({ tag: 0x0112, type: 3, count: 1, value: fields.orientation });
  const times: Entry[] = [];
  if (fields.taken) times.push(textEntry(0x9003, fields.taken));
  if (fields.zone) times.push(textEntry(0x9011, fields.zone));
  if (times.length) main.push({ tag: 0x8769, type: 4, count: 1, value: 0 });
  if (fields.position) main.push({ tag: 0x8825, type: 4, count: 1, value: 0 });
  write(main);
  const pointTo = (tag: number, directory: number) =>
    view.setUint32(8 + 2 + main.findIndex((entry) => entry.tag === tag) * 12 + 8, directory, little);
  if (times.length) pointTo(0x8769, write(times));
  if (fields.position) {
    const [north, east] = fields.position;
    pointTo(
      0x8825,
      write([
        textEntry(1, "N"),
        { tag: 2, type: 5, count: 3, value: degrees(north) },
        textEntry(3, "E"),
        { tag: 4, type: 5, count: 3, value: degrees(east) },
      ]),
    );
  }
  return bytes.slice(0, end);
}

/** `jpeg` with an EXIF segment right after its start marker. */
export function withExif(jpeg: Uint8Array, fields: ExifFields): Uint8Array<ArrayBuffer> {
  const body = tiff(fields);
  const length = 2 + 6 + body.length;
  return Uint8Array.from([
    0xff,
    0xd8,
    0xff,
    0xe1,
    length >> 8,
    length & 0xff,
    ...ascii("Exif\0").slice(0, 6),
    ...body,
    ...jpeg.subarray(2),
  ]);
}

/** The metadata segments of a JPEG in order, as "APP1 Exif". */
export function metadataSegments(jpeg: Uint8Array): string[] {
  const found: string[] = [];
  const view = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  for (let at = 2; view.getUint16(at) !== 0xffda; at += 2 + view.getUint16(at + 2)) {
    const marker = view.getUint16(at);
    if (marker === 0xfffe) found.push("COM");
    if (marker < 0xffe0 || marker > 0xffef) continue;
    const name = new TextDecoder("latin1").decode(jpeg.subarray(at + 4, at + 20)).split("\0")[0];
    found.push(`APP${marker - 0xffe0} ${name}`);
  }
  return found;
}

import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import sharp from "sharp";
import * as exifr from "exifr";
import { cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness.js";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner.js";
import type { PhotoReport } from "../src/photo.js";
import { writePhotoCopy } from "../src/photo.js";
import { metadataMarkers, taggedPhoto } from "./photo-fixtures.js";

const roots: string[] = [];
let tagged: Buffer, small: Buffer, animated: Buffer;
function write(root: string, name: string, bytes: string | Uint8Array): string {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return path;
}
function brain(): string {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  write(
    root,
    "brain.config.json",
    JSON.stringify({ modules: { "@schlessera/brain-module-travel": {} } }),
  );
  return root;
}
function hash(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}
function report(stdout: string): PhotoReport {
  return JSON.parse(stdout).photo;
}
const ALL_TAGS = { reviveValues: false, xmp: true, icc: true, iptc: true };
beforeAll(async () => {
  tagged = await taggedPhoto();
  small = await sharp({
    create: { width: 24, height: 12, channels: 4, background: { r: 120, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  const frames = Buffer.alloc(20 * 20 * 3);
  frames.fill(Buffer.from([207, 73, 52]), 0, frames.length / 2);
  frames.fill(Buffer.from([33, 91, 215]), frames.length / 2);
  animated = await sharp(frames, { raw: { width: 20, height: 20, pageHeight: 10, channels: 3 } })
    .gif({ delay: [100, 100], loop: 0 })
    .toBuffer();
  const tags = await exifr.parse(tagged, ALL_TAGS);
  expect(tags.Artist).toBe("Odysseus");
  expect(tags.DateTimeOriginal).toBe("2026:07:15 12:34:56");
  expect(tags.latitude).toBeCloseTo(38.37);
  expect(tags.longitude).toBeCloseTo(20.73);
  expect(tags.title).toBe("Odysseus in Ithaca");
  expect(tags.ProfileDescription).toBeTruthy();
  expect(tags.ObjectName).toBe("Odysseus at the headland");
  expect(metadataMarkers(tagged)).toEqual(expect.arrayContaining([0xe1, 0xe2, 0xed, 0xfe]));
  expect((await sharp(tagged).metadata()).orientation).toBe(6);
  expect((await sharp(animated).metadata()).pages).toBe(2);
});

describe("photo publication through the actual filesystem", () => {
  test("a destination arriving after the existence check survives the atomic publish", () => {
    const root = brain(),
      directory = join(root, "photos"),
      target = join(directory, "ithaca.jpg");
    mkdirSync(directory);
    const arriving = Buffer.from("Odysseus keeps the concurrent writer's file");
    const original = fs.lstatSync;
    let injected = false;
    const spy = spyOn(fs, "lstatSync").mockImplementation(((
      path: fs.PathLike,
      options?: { throwIfNoEntry?: boolean },
    ) => {
      const entry = original(path, options);
      if (String(path) === target && !entry && !injected) {
        writeFileSync(target, arriving);
        injected = true;
      }
      return entry;
    }) as typeof fs.lstatSync);
    let output: string;
    try {
      output = writePhotoCopy(directory, "ithaca", small);
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(hash(readFileSync(target))).toBe(hash(arriving));
    expect(output!).toBe(join(directory, "ithaca-2.jpg"));
    expect(hash(readFileSync(output!))).toBe(hash(small));
    expect(fs.statSync(output!).nlink, "PHOTO_SINGLE_LINK").toBe(1);
    expect(readdirSync(directory).sort()).toEqual(["ithaca-2.jpg", "ithaca.jpg"]);
  });

  test("cleanup failure after publication still reports the completed copy", () => {
    const root = brain(),
      directory = join(root, "photos");
    mkdirSync(directory);
    const spy = spyOn(fs, "unlinkSync").mockImplementation(() => {
      throw Object.assign(new Error("fixture cleanup unavailable"), { code: "EIO" });
    });
    let output: string;
    try {
      output = writePhotoCopy(directory, "ithaca", small);
    } finally {
      spy.mockRestore();
    }
    expect(output!).toBe(join(directory, "ithaca.jpg"));
    expect(hash(readFileSync(output!))).toBe(hash(small));
    const temporary = readdirSync(directory).filter((name) => name.endsWith(".tmp"));
    expect(temporary).toHaveLength(1);
    expect(hash(readFileSync(join(directory, temporary[0])))).toBe(hash(small));
  });

  test("partial bytes from a failed disk write are removed before any publication", () => {
    const root = brain(),
      directory = join(root, "photos");
    mkdirSync(directory);
    let written = 0;
    const spy = spyOn(fs, "writeFileSync").mockImplementation((file, data) => {
      if (typeof file !== "number" || !(data instanceof Uint8Array))
        throw new Error("Unexpected fixture write");
      written += fs.writeSync(file, data.subarray(0, 8));
      throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
    });
    try {
      expect(() => writePhotoCopy(directory, "ithaca", small)).toThrow("fixture disk full");
    } finally {
      spy.mockRestore();
    }
    expect(written).toBeGreaterThan(0);
    expect(readdirSync(directory)).toEqual([]);
  });
});
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});

// Keep process timezones, exit codes and both output streams at the bin
// boundary. The other cases run the same CLI serially with real codecs.
describe.serial("real travel photo CLI", () => {
  const copyPhoto = (root: string, source: string, to = "photos") =>
    runCliInProcess(root, ["travel", "photo", source, "--to", to]);

  test("reports original capture time and GPS without inventing a timezone", async () => {
    const root = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    const result = await runCli(root, [
      "travel",
      "photo",
      "inputs/ithaca.jpg",
      "--to",
      "trips/ithaca/photos",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const photo = report(result.stdout);
    expect(Object.keys(JSON.parse(result.stdout)), "PHOTO_ENVELOPE").toEqual(["photo"]);
    expect(photo.files).toHaveLength(1);
    expect(photo.files[0].source, "PHOTO_SOURCE").toBe("inputs/ithaca.jpg");
    expect(photo.files[0].date_source, "PHOTO_UNNAMED").toBe("none");
    expect(photo.errors).toEqual([]);
    expect(photo.files[0].captured_at).toBe("2026-07-15T12:34:56+02:00");
    expect(photo.files[0].location?.lat).toBeCloseTo(38.37);
    expect(photo.files[0].location?.lon).toBeCloseTo(20.73);
    expect(photo.files[0].output).toBe("trips/ithaca/photos/ithaca.jpg");
    expect(photo.files[0].bytes).toBe(readFileSync(join(root, photo.files[0].output)).length);
    const noOffset = await taggedPhoto({ offset: "" });
    write(root, "inputs/scheria.jpg", noOffset);
    const local = await runCli(root, ["travel", "photo", "inputs/scheria.jpg", "--to", "photos"], {
      TZ: "Pacific/Honolulu",
    });
    expect(local.code).toBe(0);
    expect(report(local.stdout).files[0].captured_at).toBe("2026-07-15T12:34:56");
  });

  test("retains fractional capture time and signed coordinates from a WebP EXIF block", async () => {
    const root = brain();
    const original = await taggedPhoto({ fraction: "1234", offset: "-03:30", southWest: true });
    const webp = await sharp(original).keepMetadata().webp().toBuffer();
    expect((await sharp(webp).metadata()).exif?.length).toBeGreaterThan(0);
    write(root, "inputs/ithaca.webp", webp);
    const result = await copyPhoto(root, "inputs/ithaca.webp");
    expect(result.code).toBe(0);
    const file = report(result.stdout).files[0];
    expect(file.output, "PHOTO_WEBP_OUTPUT").toBe("photos/ithaca.jpg");
    expect(file.captured_at).toBe("2026-07-15T12:34:56.1234-03:30");
    expect(file.location?.lat).toBeCloseTo(-38.37);
    expect(file.location?.lon).toBeCloseTo(-20.73);
    expect(metadataMarkers(readFileSync(join(root, file.output)))).toEqual([]);
  });

  test("reduces and rotates actual pixels before dropping orientation", async () => {
    const root = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    const result = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(result.code).toBe(0);
    const file = report(result.stdout).files[0];
    const path = join(root, file.output),
      info = await sharp(path).metadata();
    expect([info.width, info.height]).toEqual([1000, 1600]);
    expect([file.width, file.height]).toEqual([info.width, info.height]);
    expect(info.orientation).toBeUndefined();
    expect(info.isProgressive).toBe(true);
    const decoded = await sharp(path).raw().toBuffer({ resolveWithObject: true });
    for (const [x, y, colour] of [
      [100, 100, [33, 91, 215]],
      [900, 100, [224, 49, 40]],
      [100, 1500, [237, 195, 49]],
      [900, 1500, [56, 163, 92]],
    ] as const) {
      const pixel = (y * decoded.info.width + x) * decoded.info.channels;
      for (let c = 0; c < 3; c++)
        expect(Math.abs(decoded.data[pixel + c] - colour[c])).toBeLessThan(12);
    }
  });

  test("an independent metadata reader finds no EXIF GPS XMP ICC IPTC or comments in the copy", async () => {
    const root = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    const original = await exifr.parse(tagged, ALL_TAGS);
    expect(Object.keys(original).length).toBeGreaterThan(10);
    expect(metadataMarkers(tagged).length).toBeGreaterThan(4);
    const result = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(result.code).toBe(0);
    expect(report(result.stdout).files).toHaveLength(1);
    const bytes = readFileSync(join(root, report(result.stdout).files[0].output));
    expect(await exifr.parse(bytes, ALL_TAGS)).toBeUndefined();
    expect(metadataMarkers(bytes)).toEqual([]);
    const decoded = await sharp(bytes).metadata();
    expect(decoded.format).toBe("jpeg");
    expect(decoded.hasProfile).toBe(false);
    for (const key of ["exif", "xmp", "icc", "iptc"] as const) expect(decoded[key]).toBeUndefined();
  });

  test("existing output bytes survive and reruns choose deterministic suffixes", async () => {
    const root = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    const existing = Buffer.from("Odysseus keeps this existing photo");
    write(root, "photos/ithaca.jpg", existing);
    const first = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(first.code).toBe(0);
    expect(hash(readFileSync(join(root, "photos/ithaca.jpg")))).toBe(hash(existing));
    expect(report(first.stdout).files[0].output).toBe("photos/ithaca-2.jpg");
    const second = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(second.code).toBe(0);
    expect(report(second.stdout).files[0].output).toBe("photos/ithaca-3.jpg");
    expect(hash(readFileSync(join(root, "inputs/ithaca.jpg")))).toBe(hash(tagged));
    expect(readdirSync(join(root, "photos")).sort()).toEqual([
      "ithaca-2.jpg",
      "ithaca-3.jpg",
      "ithaca.jpg",
    ]);
  });

  test("a source in the output directory is never replaced by its stripped copy", async () => {
    const root = brain();
    write(root, "photos/ithaca.jpg", tagged);
    const result = await copyPhoto(root, "photos/ithaca.jpg");
    expect(result.code).toBe(0);
    expect(report(result.stdout).files[0].output).toBe("photos/ithaca-2.jpg");
    expect(hash(readFileSync(join(root, "photos/ithaca.jpg")))).toBe(hash(tagged));
    expect(
      (await exifr.parse(readFileSync(join(root, "photos/ithaca.jpg")), ALL_TAGS)).Artist,
    ).toBe("Odysseus");
  });

  test("small transparent inputs become white-backed JPEGs without upscaling or fabricated capture data", async () => {
    const root = brain();
    write(root, "inputs/penelope.png", small);
    const result = await copyPhoto(root, "inputs/penelope.png");
    expect(result.code).toBe(0);
    const file = report(result.stdout).files[0];
    const bytes = readFileSync(join(root, file.output)),
      info = await sharp(bytes).metadata();
    expect(info.format).toBe("jpeg");
    expect([info.width, info.height]).toEqual([24, 12]);
    expect(file.captured_at).toBeNull();
    expect(file.location).toBeNull();
    const pixels = await sharp(bytes).raw().toBuffer();
    expect(pixels).toHaveLength(24 * 12 * 3);
    expect(
      pixels.every((channel) => channel === 255),
      "PHOTO_WHITE_BACKGROUND",
    ).toBe(true);
    expect(file, "PHOTO_PNG_REPORT").toMatchObject({
      source: "inputs/penelope.png",
      output: "photos/penelope.jpg",
      width: 24,
      height: 12,
      bytes: bytes.length,
    });
  });

  test("valid zero GPS coordinates survive and impossible EXIF dates stay unknown", async () => {
    const root = brain();
    const invalidDate = await taggedPhoto({ date: "2026:02:30 12:00:00", zeroGps: true });
    write(root, "inputs/ithaca.jpg", invalidDate);
    const result = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(result.code).toBe(0);
    const file = report(result.stdout).files[0];
    expect(file.location).toEqual({ lat: 0, lon: 0 });
    expect(file.captured_at).toBeNull();
  });

  test("explicit source files outside the brain are read without storage or modification", async () => {
    const root = brain(),
      originals = brain(),
      input = write(originals, "camera/ithaca.jpg", tagged);
    const result = await copyPhoto(root, input);
    expect(result.code).toBe(0);
    expect(report(result.stdout).files).toHaveLength(1);
    const copy = report(result.stdout).files[0];
    expect(copy.source, "PHOTO_EXTERNAL_SOURCE").toBe(input);
    expect(copy.output, "PHOTO_EXTERNAL_PATH").toBe("photos/ithaca.jpg");
    expect(readdirSync(join(root, "photos")), "PHOTO_NO_SIDECAR").toEqual(["ithaca.jpg"]);
    expect(metadataMarkers(readFileSync(join(root, copy.output)))).toEqual([]);
    expect(hash(readFileSync(input))).toBe(hash(tagged));
    expect(readdirSync(join(originals, "camera"))).toEqual(["ithaca.jpg"]);
  });

  test("batch errors name invalid inputs and never leave misleading completed files", async () => {
    const root = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    write(root, "inputs/troy.jpg", "not an image");
    const result = await runCli(root, [
      "travel",
      "photo",
      "inputs/troy.jpg",
      "inputs/absent.jpg",
      "inputs/ithaca.jpg",
      "--to",
      "photos",
    ]);
    expect(result.code).toBe(2);
    const photo = report(result.stdout);
    expect(photo.files.map((file) => file.source)).toEqual(["inputs/ithaca.jpg"]);
    expect(photo.errors.map((error) => error.source)).toEqual([
      "inputs/troy.jpg",
      "inputs/absent.jpg",
    ]);
    expect(photo.errors[0].message, "PHOTO_INVALID_IMAGE").toMatch(/unsupported|image format/i);
    expect(photo.errors[1].message, "PHOTO_MISSING_FILE").toContain("ENOENT");
    expect(result.stderr, "PHOTO_JSON_STDERR").toBe("");
    expect(readdirSync(join(root, "photos"))).toEqual(["ithaca.jpg"]);
    expect(readFileSync(join(root, "inputs/troy.jpg"), "utf8")).toBe("not an image");
  });

  test("truncated pixel data fails before publishing even when its header is readable", async () => {
    const root = brain();
    const scan = tagged.indexOf(Buffer.from([0xff, 0xda]));
    const truncated = tagged.subarray(0, scan + 20);
    expect((await sharp(truncated).metadata()).width).toBe(3200);
    write(root, "inputs/ithaca.jpg", truncated);
    const result = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(result.code).toBe(2);
    const photo = report(result.stdout);
    expect(photo.errors).toHaveLength(1);
    expect(photo.files).toEqual([]);
    expect(readdirSync(join(root, "photos"))).toEqual([]);
  });

  test("animations are refused instead of silently retaining only one frame", async () => {
    const root = brain();
    write(root, "inputs/ithaca.gif", animated);
    const result = await copyPhoto(root, "inputs/ithaca.gif");
    expect(result.code).toBe(2);
    const photo = report(result.stdout);
    expect(photo.files).toEqual([]);
    expect(photo.errors[0].message).toMatch(/frame|page|animated/i);
    expect(
      photo.errors.map((error) => error.source),
      "PHOTO_ANIMATION_SOURCE",
    ).toEqual(["inputs/ithaca.gif"]);
    expect(readdirSync(join(root, "photos")), "PHOTO_NO_ANIMATION").toEqual([]);
  });

  test("escaping and symlinked output directories are refused through the CLI", async () => {
    const root = brain(),
      outside = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    symlinkSync(outside, join(root, "outside-link"));
    symlinkSync(join(outside, "new"), join(root, "dangling-link"));
    mkdirSync(join(root, "photos"));
    symlinkSync("photos", join(root, "inside-link"));
    for (const to of [
      outside,
      "../" + outside.split("/").at(-1),
      "outside-link",
      "dangling-link",
      "inside-link",
    ]) {
      const result = await copyPhoto(root, "inputs/ithaca.jpg", to);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/root|symlink|outside/i);
    }
    expect(readdirSync(join(root, "photos"))).toEqual([]);
    expect(readdirSync(outside).sort()).toEqual(["brain.config.json", "node_modules"]);
  });

  test("a symlink at the output filename cannot overwrite its target", async () => {
    const root = brain(),
      outside = brain();
    write(root, "inputs/ithaca.jpg", tagged);
    const retained = write(outside, "retained.jpg", "Odysseus retains this");
    mkdirSync(join(root, "photos"));
    symlinkSync(retained, join(root, "photos/ithaca.jpg"));
    const result = await copyPhoto(root, "inputs/ithaca.jpg");
    expect(result.code).toBe(2);
    expect(report(result.stdout).files).toEqual([]);
    expect(report(result.stdout).errors[0].message).toMatch(/symlink/i);
    expect(readFileSync(retained, "utf8")).toBe("Odysseus retains this");
  });

  test("argument errors do no work and dash-leading filenames remain positional after --", async () => {
    const root = brain();
    write(root, "-ithaca.png", small);
    for (const [args, diagnostic] of [
      [[], "Usage: brain travel photo <files> --to <dir>"],
      [["--to", "photos"], "Usage: brain travel photo <files> --to <dir>"],
      [["-ithaca.png"], "Unknown photo argument: -ithaca.png. Use --"],
      [["-ithaca.png", "--to"], "Unknown photo argument: -ithaca.png. Use --"],
      [["--to", "photos", "--to", "other", "inputs/no.jpg"], "Duplicate --to."],
      [["ithaca.png", "--to"], "--to requires a value."],
      [["ithaca.png", "--to", "-photos"], "--to requires a value."],
    ] as const) {
      const run = args.length === 1 ? runCli : runCliInProcess;
      const result = await run(root, ["travel", "photo", ...args]);
      expect(result.code, "PHOTO_ARGUMENT_EXIT").toBe(1);
      expect(result.stderr, "PHOTO_ARGUMENT_DIAGNOSTIC").toContain(diagnostic);
      expect(result.stdout, "PHOTO_REFUSAL_STDOUT").toBe("");
      expect(existsSync(join(root, "photos")), "PHOTO_NO_EARLY_OUTPUT").toBe(false);
    }
    const result = await runCli(root, [
      "travel",
      "photo",
      "--to",
      "photos",
      "--json",
      "--",
      "-ithaca.png",
    ]);
    expect(result.code).toBe(0);
    expect(report(result.stdout).files[0].source).toBe("-ithaca.png");
    const human = await runCli(root, [
      "travel",
      "photo",
      "--to",
      "photos",
      "--human",
      "--",
      "-ithaca.png",
    ]);
    expect(human.code).toBe(0);
    expect(human.stdout.trim(), "PHOTO_HUMAN_COPY").toBe(
      "-ithaca.png → photos/-ithaca-2.jpg (24×12)",
    );
    expect(human.stderr).toBe("");
  });

  test("a mixed human batch separates saved paths from per-input errors", async () => {
    const root = brain();
    write(root, "inputs/ithaca.png", small);
    write(root, "inputs/scheria.png", small);
    const result = await runCli(root, [
      "travel",
      "photo",
      "inputs/ithaca.png",
      "inputs",
      "inputs/scheria.png",
      "--to",
      "photos",
      "--human",
    ]);
    expect(result.code, "PHOTO_MIXED_EXIT").toBe(2);
    expect(result.stdout.trim().split("\n"), "PHOTO_HUMAN_SUCCESSES").toEqual([
      "inputs/ithaca.png → photos/ithaca.jpg (24×12)",
      "inputs/scheria.png → photos/scheria.jpg (24×12)",
    ]);
    expect(result.stderr.trim(), "PHOTO_HUMAN_ERROR").toBe("inputs: Photo source is not a file");
    expect(readdirSync(join(root, "photos")).sort()).toEqual(["ithaca.jpg", "scheria.jpg"]);
  });

  test("a readable vector is refused before a JPEG is published", async () => {
    const root = brain();
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12"/></svg>';
    const path = write(root, "inputs/ithaca.svg", svg);
    expect((await sharp(path).metadata()).format).toBe("svg");
    const result = await copyPhoto(root, "inputs/ithaca.svg");
    expect(result.code, "PHOTO_VECTOR_REFUSED").toBe(2);
    expect(report(result.stdout), "PHOTO_RASTER_DIAGNOSTIC").toEqual({
      files: [],
      errors: [{ source: "inputs/ithaca.svg", message: "Photo requires a supported raster image" }],
    });
    expect(readdirSync(join(root, "photos"))).toEqual([]);
  });

  test("camera fields are validated independently at their boundaries", async () => {
    const root = brain();
    // Tiny real EXIF blocks keep this matrix independent of the rotation fixture.
    const cameras = [
      ["ithaca", 90, 180, "0012", "+00:00"],
      ["scheria", 91, 20, "12x", "-03:30"],
      ["troy", 38, 181, "03", "+24:00"],
      ["pylos", 38, 20, "1", "+02:60"],
    ] as const;
    const inputs: string[] = [];
    for (const [name, lat, lon, fraction, offset] of cameras) {
      const source = `inputs/${name}.jpg`;
      const bytes = await sharp(small)
        .withExif({
          IFD2: {
            DateTimeOriginal: "2026:07:12 08:09:10",
            SubSecTimeOriginal: fraction,
            OffsetTimeOriginal: offset,
          },
          IFD3: {
            GPSLatitudeRef: "N",
            GPSLongitudeRef: "E",
            GPSLatitude: `${lat}/1 0/1 0/1`,
            GPSLongitude: `${lon}/1 0/1 0/1`,
          },
        })
        .jpeg()
        .toBuffer();
      write(root, source, bytes);
      inputs.push(source);
    }
    const result = await runCliInProcess(root, [
      "travel",
      "photo",
      ...inputs,
      "--to",
      "photos",
      "--json",
    ]);
    expect(result.code, result.stderr).toBe(0);
    const { files, errors } = report(result.stdout);
    expect(errors).toEqual([]);
    expect(
      files.map((file) => file.source),
      "PHOTO_CAMERA_ORDER",
    ).toEqual(inputs);
    expect(
      files.map((file) => file.location),
      "PHOTO_GPS_BOUNDS",
    ).toEqual([{ lat: 90, lon: 180 }, null, null, { lat: 38, lon: 20 }]);
    expect(
      files.map((file) => file.captured_at),
      "PHOTO_CAMERA_TIME",
    ).toEqual([
      "2026-07-12T08:09:10.0012+00:00",
      "2026-07-12T08:09:10-03:30",
      "2026-07-12T08:09:10.03",
      "2026-07-12T08:09:10.1",
    ]);
    for (const file of files) {
      const jpeg = readFileSync(join(root, file.output));
      expect(file.bytes, "PHOTO_ENCODED_SIZE").toBe(jpeg.length);
      expect(metadataMarkers(jpeg)).toEqual([]);
    }
  });
});

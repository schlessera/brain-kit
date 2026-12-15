import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import sharp from "sharp";
import * as exifr from "exifr";
import { cleanup, makeTempBrain, runCli, type CliResult } from "../../core/tests/cli-harness.js";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner.js";
import type { PhotoReport, PhotoResult } from "../src/photo.js";
import { parseGpx } from "../src/route-gpx.js";
import { taggedPhoto } from "./photo-fixtures.js";
import { validateOutputNaming } from "../src/output-naming.js";

const roots: string[] = [];
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const track = readFileSync(join(import.meta.dir, "fixtures/routes/odysseus.gpx"));
let plain: Buffer, portrait: Buffer, tagged: Buffer, invalid: Buffer;
beforeAll(async () => {
  plain = await sharp({ create: { width: 24, height: 12, channels: 3, background: "white" } })
    .jpeg()
    .toBuffer();
  portrait = await sharp(plain).rotate(90).jpeg().toBuffer();
  tagged = await taggedPhoto({ date: "2026:09:27 00:30:00", offset: "+14:00", fraction: "123" });
  invalid = await taggedPhoto({ date: "2026:02:30 12:00:00" });
  expect((await sharp(plain).metadata()).format).toBe("jpeg");
  expect((await exifr.parse(tagged, { reviveValues: false })).DateTimeOriginal).toBe(
    "2026:09:27 00:30:00",
  );
});
function brain(): string {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ modules: { "@schlessera/brain-module-travel": {} } }),
  );
  mkdirSync(join(root, "inputs"));
  writeFileSync(join(root, "inputs/IMG_4711.jpg"), plain);
  writeFileSync(join(root, "inputs/IMG_4712.jpg"), portrait);
  writeFileSync(join(root, "inputs/camera.jpg"), tagged);
  writeFileSync(join(root, "inputs/invalid.jpg"), invalid);
  writeFileSync(join(root, "inputs/Recorded.GPX"), track);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});
// Keep actual process timezones, stdio and exit statuses at the bin boundary.
// Other combinations run the same CLI serially with a fresh brain context.
const photo = (
  root: string,
  flags: string[],
  input = "inputs/IMG_4711.jpg",
  run = runCliInProcess,
) => run(root, ["travel", "photo", input, "--to", "copies", ...flags, "--json"]);
const route = (root: string, flags: string[], run = runCliInProcess) =>
  run(root, ["travel", "route", "inputs/Recorded.GPX", "--to", "routes", ...flags, "--json"]);

async function checkCopy(root: string, file: PhotoResult) {
  const bytes = readFileSync(join(root, file.output));
  expect(file.bytes, "PHOTO_SAVED_BYTES").toBe(bytes.length);
  const info = await sharp(bytes).metadata();
  expect(info.format, "PHOTO_SAVED_FORMAT").toBe("jpeg");
  expect([file.width, file.height], "PHOTO_SAVED_DIMENSIONS").toEqual([info.width, info.height]);
}

async function savedPhoto(root: string, result: CliResult, input: string) {
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const report: PhotoReport = JSON.parse(result.stdout).photo;
  expect(report.errors, "PHOTO_UNEXPECTED_ERRORS").toEqual([]);
  expect(report.files, "PHOTO_SINGLE_RESULT").toHaveLength(1);
  const file = report.files[0];
  expect(file.source, "PHOTO_INPUT_PATH").toBe(input);
  await checkCopy(root, file);
  return file;
}

function savedRoute(root: string, result: CliResult, path: string, dateSource: "flag" | "none") {
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const saved = JSON.parse(result.stdout).route;
  expect(saved.gpx, "ROUTE_NAMED_PATH").toBe(path);
  expect(saved.date_source, "ROUTE_DATE_SOURCE").toBe(dateSource);
  expect(saved, "ROUTE_LOCAL_REPORT").toEqual(
    expect.objectContaining({
      source_kind: "local_gpx",
      points: 4,
      segments: 1,
      recorded_duration_s: 180,
      ascent_m: 20,
      trim: { start_m: 0, end_m: 0 },
    }),
  );
  expect(saved.distance_km, "ROUTE_DISTANCE").toBeCloseTo(0.333585, 6);
  expect(existsSync(join(root, path)), "ROUTE_FILE_PUBLISHED").toBe(true);
  const written = readFileSync(join(root, path), "utf8");
  expect(parseGpx(written).segments, "ROUTE_SAVED_POINTS").toEqual(
    parseGpx(track.toString()).segments,
  );
  expect(written, "ROUTE_SOURCE_METADATA").not.toContain("Departure to be trimmed");
  return written;
}

function refused(root: string, command: "photo" | "route", result: CliResult, message: string) {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim(), "NAMING_DIAGNOSTIC").toBe(
    command === "route" ? "Route import failed: " + message : message,
  );
  expect(existsSync(join(root, command === "photo" ? "copies" : "routes"))).toBe(false);
}

const DATE_REFUSAL = "--date requires a valid calendar date in YYYY-MM-DD form.";
const SLUG_REFUSAL =
  "--name descriptor must contain an ASCII letter, digit, underscore or hyphen after accent folding.";
const naming = (options: { name?: string; date?: string }, forceDate = false) => {
  try {
    return validateOutputNaming(options, forceDate);
  } catch (error) {
    return (error as Error).message;
  }
};

describe("output naming rules", () => {
  test("nonexistent, malformed and year-zero dates refuse with the calendar diagnostic", () => {
    const dates = [
      "2026-02-30",
      "2026-02-29",
      "1900-02-29",
      "2026-04-31",
      "0000-01-01",
      "2026-13-01",
      "2026-1-01",
      "2026-09-27T00:00:00Z",
    ];
    expect(dates.map((date) => naming({ date }))).toEqual(dates.map(() => DATE_REFUSAL));
    expect(dates.map((date) => naming({ name: "Ferry", date }))).toEqual(
      dates.map(() => DATE_REFUSAL),
    );
  });

  test("valid leap days and dates before year 100 keep the exact supplied calendar", () => {
    const dates = ["2024-02-29", "2000-02-29", "0001-01-01", "0099-12-31"];
    expect(dates.map((date) => naming({ name: "Ferry", date }))).toEqual(
      dates.map((date) => ({ slug: "ferry", date })),
    );
  });

  test("descriptors fold accents to the approved slug, and empty slugs refuse", () => {
    const labels = [
      ["Café in Ithaca", "cafe-in-ithaca"],
      ["Cafe\u0301 in Ithaca", "cafe-in-ithaca"],
      ["Straße", "stra-e"],
      ["Plan.v2", "plan-v2"],
      ["Ferry__to-Scheria", "ferry__to-scheria"],
    ];
    expect(labels.map(([name]) => naming({ name }))).toEqual(
      labels.map(([, slug]) => ({ slug, date: undefined })),
    );
    expect(["Αθήνα", ".. /"].map((name) => naming({ name, date: "2026-09-27" }))).toEqual([
      SLUG_REFUSAL,
      SLUG_REFUSAL,
    ]);
  });

  test("forcing the date requires a valid date", () => {
    expect([
      naming({}, true),
      naming({ name: "Ferry" }, true),
      naming({ date: "2026-02-30" }, true),
      naming({ date: "2026-09-28" }, true),
    ]).toEqual([
      "--force-date requires a valid --date calendar date.",
      "--force-date requires a valid --date calendar date.",
      DATE_REFUSAL,
      { date: "2026-09-28" },
    ]);
  });
});

describe.serial("real CLI output naming", () => {
  const camera = "inputs/camera.jpg";
  const captured = "2026-09-27T00:30:00.123+14:00";

  test("legacy names report no applied naming date with nonempty capture metadata", async () => {
    const root = brain();
    for (const [flags, name] of [
      [[], "camera.jpg"],
      [["--date", "2026-09-28"], "camera-2.jpg"],
      [["--date", "2026-09-28", "--force-date"], "camera-3.jpg"],
    ] as const) {
      const file = await savedPhoto(root, await photo(root, [...flags], camera), camera);
      expect(file.output, "LEGACY_PHOTO_SUFFIX").toBe("copies/" + name);
      expect(file.captured_at).toBe(captured);
      expect(file.date_source).toBe("none");
    }
    savedRoute(root, await route(root, ["--date", "2026-09-28"]), "routes/recorded.gpx", "none");
    expect(hash(readFileSync(join(root, camera)))).toBe(hash(tagged));
    expect(hash(readFileSync(join(root, "inputs/Recorded.GPX")))).toBe(hash(track));
  });

  test("named photos use camera calendar date unless a valid flag is forced", async () => {
    const root = brain();
    const flags = ["--name", "Ferry to Scheria", "--date", "2026-09-28"];
    for (const [tz, suffix] of [
      ["Pacific/Honolulu", ""],
      ["Pacific/Kiritimati", "-2"],
    ]) {
      const p = await runCli(
        root,
        ["travel", "photo", camera, "--to", "copies", ...flags, "--json"],
        { TZ: tz },
      );
      const file = await savedPhoto(root, p, camera);
      expect(file.captured_at).toBe(captured);
      expect(file.output).toBe("copies/2026-09-27-ferry-to-scheria" + suffix + ".jpg");
      expect(file.date_source).toBe("exif");
    }
    const forced = await photo(root, [...flags, "--force-date"], camera, runCli);
    expect(await savedPhoto(root, forced, camera)).toMatchObject({
      output: "copies/2026-09-28-ferry-to-scheria.jpg",
      date_source: "flag",
      captured_at: captured,
    });
    const exifOnly = await photo(root, ["--name", "Camera date"], camera);
    expect(await savedPhoto(root, exifOnly, camera)).toMatchObject({
      output: "copies/2026-09-27-camera-date.jpg",
      date_source: "exif",
      captured_at: captured,
    });
    expect(hash(readFileSync(join(root, camera)))).toBe(hash(tagged));
  });

  test("missing or invalid EXIF falls back to the flag or undated", async () => {
    for (const input of ["inputs/IMG_4711.jpg", "inputs/invalid.jpg"]) {
      const root = brain();
      for (const [flags, expected, source] of [
        [
          ["--name", "Ferry to Scheria", "--date", "2026-09-27"],
          "2026-09-27-ferry-to-scheria.jpg",
          "flag",
        ],
        [["--name", "Ferry to Scheria"], "undated-ferry-to-scheria.jpg", "none"],
      ] as const) {
        const result = await photo(root, [...flags], input);
        const file = await savedPhoto(root, result, input);
        expect(file).toMatchObject({
          output: "copies/" + expected,
          date_source: source,
          captured_at: null,
        });
      }
    }
  });

  test("batch naming and existing outputs retain non-overwriting suffixes", async () => {
    const root = brain();
    mkdirSync(join(root, "copies"));
    const stem = "2026-09-27-ferry-to-scheria";
    const occupied = join(root, "copies", stem + ".jpg");
    writeFileSync(occupied, "Odysseus keeps the existing copy");
    const inputs = ["inputs/IMG_4711.jpg", "inputs/IMG_4712.jpg"];
    for (const [to, suffixes] of [
      ["copies", ["-2", "-3"]],
      ["fresh-copies", ["", "-2"]],
    ] as const) {
      const result = await runCliInProcess(root, [
        "travel",
        "photo",
        ...inputs,
        "--to",
        to,
        "--name",
        "Ferry to Scheria",
        "--date",
        "2026-09-27",
        "--json",
      ]);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      const report: PhotoReport = JSON.parse(result.stdout).photo;
      expect(report.errors).toEqual([]);
      const paths = suffixes.map((suffix) => stem + suffix + ".jpg");
      expect(report.files.map((f) => f.output)).toEqual(paths.map((name) => to + "/" + name));
      expect(
        report.files.map((f) => f.source),
        "BATCH_SOURCE_ORDER",
      ).toEqual(inputs);
      expect(report.files.map((f) => f.date_source)).toEqual(["flag", "flag"]);
      expect(
        report.files.map((f) => [f.width, f.height]),
        "BATCH_INPUT_IDENTITY",
      ).toEqual([
        [24, 12],
        [12, 24],
      ]);
      for (const file of report.files) await checkCopy(root, file);
      expect(readdirSync(join(root, to)).sort(), "BATCH_PUBLISHED_FILES").toEqual(
        (to === "copies" ? [stem + ".jpg", ...paths] : paths).sort(),
      );
    }
    expect(readFileSync(occupied, "utf8")).toBe("Odysseus keeps the existing copy");
    expect(hash(readFileSync(join(root, inputs[0])))).toBe(hash(plain));
    expect(hash(readFileSync(join(root, inputs[1])))).toBe(hash(portrait));
  });

  test("a failed middle input consumes no suffix and keeps both successful copies", async () => {
    const root = brain();
    const result = await runCliInProcess(root, [
      "travel",
      "photo",
      "inputs/IMG_4711.jpg",
      "inputs/Recorded.GPX",
      "inputs/IMG_4712.jpg",
      "--to",
      "copies",
      "--name",
      "Ferry",
      "--json",
    ]);
    expect(result.code, "PARTIAL_PHOTO_EXIT").toBe(2);
    expect(result.stderr).toBe("");
    const report: PhotoReport = JSON.parse(result.stdout).photo;
    expect(
      report.errors.map((e) => e.source),
      "PARTIAL_PHOTO_ERRORS",
    ).toEqual(["inputs/Recorded.GPX"]);
    expect(
      report.files.map((f) => [f.source, f.output]),
      "PARTIAL_PHOTO_OUTPUTS",
    ).toEqual([
      ["inputs/IMG_4711.jpg", "copies/undated-ferry.jpg"],
      ["inputs/IMG_4712.jpg", "copies/undated-ferry-2.jpg"],
    ]);
    for (const file of report.files) await checkCopy(root, file);
    expect(readdirSync(join(root, "copies")).sort()).toEqual([
      "undated-ferry-2.jpg",
      "undated-ferry.jpg",
    ]);
  });

  test("named local routes report the applied flag date without using track timestamps", async () => {
    const root = brain();
    const name = ["--name", "Ferry to Scheria"];
    const dated = [...name, "--date", "2026-09-27"];
    const path = "routes/2026-09-27-ferry-to-scheria.gpx";
    const first = savedRoute(root, await route(root, dated), path, "flag");
    savedRoute(root, await route(root, name), "routes/ferry-to-scheria.gpx", "none");
    const repeated = savedRoute(
      root,
      await route(root, dated),
      "routes/2026-09-27-ferry-to-scheria-2.gpx",
      "flag",
    );
    expect(repeated).toBe(first);
    expect(readFileSync(join(root, path), "utf8"), "ROUTE_ORIGINAL_PRESERVED").toBe(first);
    expect(hash(readFileSync(join(root, "inputs/Recorded.GPX")))).toBe(hash(track));
  });

  test("a route skips consecutive occupied names without replacing either file", async () => {
    const root = brain();
    mkdirSync(join(root, "routes"));
    const occupied = ["ferry.gpx", "ferry-2.gpx"];
    for (const name of occupied) writeFileSync(join(root, "routes", name), "Existing " + name);
    savedRoute(root, await route(root, ["--name", "Ferry"]), "routes/ferry-3.gpx", "none");
    for (const name of occupied)
      expect(readFileSync(join(root, "routes", name), "utf8")).toBe("Existing " + name);
  });

  test("complete descriptors use exactly approved accent folding in both real commands", async () => {
    const root = brain();
    for (const [label, slug, run] of [
      ["Cafe\u0301 in Ithaca", "cafe-in-ithaca", runCli],
      ["Café.v2", "cafe-v2", runCliInProcess],
    ] as const) {
      const flags = ["--name", label, "--date", "2026-09-27"];
      const p = await photo(root, flags, "inputs/IMG_4711.jpg", run);
      const file = await savedPhoto(root, p, "inputs/IMG_4711.jpg");
      expect(file.output, "PHOTO_COMPLETE_DESCRIPTOR").toBe("copies/2026-09-27-" + slug + ".jpg");
      expect(file.date_source).toBe("flag");
      const r = await route(root, flags, run);
      savedRoute(root, r, "routes/2026-09-27-" + slug + ".gpx", "flag");
    }
  });

  test("invalid calendar dates and empty slugs refuse before any output directory", async () => {
    for (const [flags, message, run] of [
      [["--date", "2026-02-30"], DATE_REFUSAL, runCli],
      [["--name", "Αθήνα"], SLUG_REFUSAL, runCliInProcess],
    ] as const) {
      const root = brain();
      refused(root, "photo", await photo(root, [...flags], "inputs/IMG_4711.jpg", run), message);
      refused(root, "route", await route(root, [...flags], run), message);
      expect(hash(readFileSync(join(root, "inputs/IMG_4711.jpg")))).toBe(hash(plain));
      expect(hash(readFileSync(join(root, "inputs/Recorded.GPX")))).toBe(hash(track));
    }
  });

  test("force requires a valid date even without a name; option values and duplicates refuse", async () => {
    for (const [flags, message] of [
      [["--name"], "--name requires a value."],
      [["--date"], "--date requires a value."],
      [["--name", "Ferry", "--name", "Scheria"], "Duplicate --name."],
      [["--date", "2026-09-27", "--date", "2026-09-28"], "Duplicate --date."],
      [["--to", "elsewhere"], "Duplicate --to."],
    ] as const) {
      const root = brain();
      refused(root, "photo", await photo(root, [...flags]), message);
      refused(root, "route", await route(root, [...flags]), message);
    }
    for (const [flags, message] of [
      [["--force-date"], "--force-date requires a valid --date calendar date."],
      [["--force-date", "--date", "2026-02-30"], DATE_REFUSAL],
      [["--date", "2026-09-27", "--force-date", "--force-date"], "Duplicate --force-date."],
    ] as const) {
      const root = brain();
      refused(root, "photo", await photo(root, [...flags]), message);
    }
    const root = brain();
    refused(
      root,
      "route",
      await route(root, ["--force-date"]),
      "Unknown route argument: --force-date",
    );
  });

  test("a date before year 100 keeps its exact supplied calendar in the route name", async () => {
    const root = brain();
    const r = await route(root, ["--name", "Ferry", "--date", "0001-01-01"]);
    savedRoute(root, r, "routes/0001-01-01-ferry.gpx", "flag");
  });

  test("named output containment and symlink guards remain active", async () => {
    const root = brain(),
      outside = brain();
    symlinkSync(outside, join(root, "linked"));
    for (const sub of ["photo", "route"]) {
      const source = sub === "photo" ? "inputs/IMG_4711.jpg" : "inputs/Recorded.GPX";
      for (const to of ["../escaped", "linked/copies"]) {
        const r = await runCliInProcess(root, [
          "travel",
          sub,
          source,
          "--to",
          to,
          "--name",
          "Ferry",
          "--date",
          "2026-09-27",
          "--json",
        ]);
        expect(r.code).toBe(1);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain(
          sub === "photo"
            ? "Photo output must stay inside the brain root"
            : "Route output directory escapes the brain root.",
        );
      }
    }
    expect(readdirSync(outside)).not.toContain("copies");
    mkdirSync(join(root, "copies"));
    const retained = join(outside, "retained.jpg");
    writeFileSync(retained, "Odysseus keeps the target");
    symlinkSync(retained, join(root, "copies/2026-09-27-ferry.jpg"));
    const r = await photo(
      root,
      ["--name", "Ferry", "--date", "2026-09-27"],
      "inputs/IMG_4711.jpg",
      runCli,
    );
    expect(r.code).toBe(2);
    const report: PhotoReport = JSON.parse(r.stdout).photo;
    expect(report.files, "REFUSED_PHOTO_FILES").toEqual([]);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].source, "REFUSED_PHOTO_SOURCE").toBe("inputs/IMG_4711.jpg");
    expect(report.errors[0].message).toMatch(/symlink/);
    expect(readdirSync(join(root, "copies"))).toEqual(["2026-09-27-ferry.jpg"]);
    expect(readFileSync(retained, "utf8")).toBe("Odysseus keeps the target");
  });
});

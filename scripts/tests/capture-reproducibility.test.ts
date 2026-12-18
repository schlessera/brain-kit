import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compareCaptures } from "../captures/compare.ts";
import { sha256 } from "../captures/hash.ts";
import { verifyCaptureStylesheets } from "../captures/prebuilt.ts";
import {
  DEFAULT_RASTER_CONCURRENCY,
  parseRasterConcurrency,
  priorPaintFilename,
  runRasterPairs,
} from "../captures/raster-pool.ts";

const ROOT = resolve(import.meta.dir, "../..");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function writeRun(
  dir: string,
  options: {
    pngBytes: Buffer;
    storybookBuildSha256?: string;
    includeProvenance?: boolean;
    recordedChecksum?: string;
    frameHash?: string;
  },
) {
  await mkdir(dir, { recursive: true });
  const file = "odysseus-chat-dark.png";
  await writeFile(join(dir, file), options.pngBytes);
  const artifact: Record<string, unknown> = {
    id: "rank-five-reorder",
    files: [{ file, sha256: options.recordedChecksum ?? sha256(options.pngBytes) }],
    readiness: { frame_sha256: [options.frameHash ?? "a".repeat(64)] },
  };
  if (options.includeProvenance ?? true) {
    artifact.provenance = { storybook_build_sha256: options.storybookBuildSha256 };
  }
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ artifacts: [artifact] }, null, 2));
}

test("compareCaptures enforces strict byte equality and single-build storybook provenance", async () => {
  const base = await makeTemp("odysseus-capture-compare-");
  const first = join(base, "first");
  const second = join(base, "second");
  const bytes = Buffer.from("odysseus-pixel-stream-2026-07-12");
  const buildHash = "1".repeat(64);

  await writeRun(first, { pngBytes: bytes, storybookBuildSha256: buildHash });
  await writeRun(second, { pngBytes: bytes, storybookBuildSha256: buildHash });
  expect(
    await compareCaptures(first, second, { expectedStorybookBuildSha256: buildHash }),
    "IDENTICAL_SINGLE_BUILD_PASSES",
  ).toEqual({
    recipes: 1,
    exact_files: 1,
    varying_fields: [],
    storybook_build_sha256: buildHash,
  });

  // Single-byte pixel mutation fails loudly.
  const mutated = Buffer.from(bytes);
  mutated[mutated.length - 1] ^= 0xff;
  await writeRun(second, { pngBytes: mutated, storybookBuildSha256: buildHash });
  await expect(
    compareCaptures(first, second, { expectedStorybookBuildSha256: buildHash }),
    "SINGLE_BYTE_DIFF_REFUSED",
  ).rejects.toThrow("differs between unchanged runs");

  // Mismatched storybook_build_sha256 between runs is refused.
  await writeRun(second, { pngBytes: bytes, storybookBuildSha256: "2".repeat(64) });
  await expect(
    compareCaptures(first, second, { expectedStorybookBuildSha256: buildHash }),
    "MISMATCHED_STORYBOOK_HASH_REFUSED",
  ).rejects.toThrow("storybook_build_sha256 differs between runs");

  // Both runs agreeing on a hash that differs from the verified single build is refused.
  await writeRun(first, { pngBytes: bytes, storybookBuildSha256: "2".repeat(64) });
  await expect(
    compareCaptures(first, second, { expectedStorybookBuildSha256: buildHash }),
    "DRIFTED_SINGLE_BUILD_REFUSED",
  ).rejects.toThrow("differs from the verified single build");

  // Missing or malformed storybook_build_sha256 when provenance is present is refused.
  await writeRun(first, { pngBytes: bytes, storybookBuildSha256: "not-a-sha" });
  await writeRun(second, { pngBytes: bytes, storybookBuildSha256: "not-a-sha" });
  await expect(compareCaptures(first, second), "MALFORMED_STORYBOOK_HASH_REFUSED").rejects.toThrow(
    "provenance lacks a valid storybook_build_sha256",
  );

  // Synthetic raster manifests without provenance remain accepted when no expected hash is set.
  await writeRun(first, { pngBytes: bytes, includeProvenance: false });
  await writeRun(second, { pngBytes: bytes, includeProvenance: false });
  expect(await compareCaptures(first, second), "RASTER_MANIFEST_WITHOUT_PROVENANCE").toEqual({
    recipes: 1,
    exact_files: 1,
    varying_fields: [],
  });
});

test("verifyCaptureStylesheets fails closed when built stylesheets are missing or empty", async () => {
  const root = await makeTemp("odysseus-capture-prebuilt-");
  expect(() => verifyCaptureStylesheets(root), "MISSING_STYLESHEETS_REFUSED").toThrow(
    "Built capture stylesheets are missing or invalid",
  );
  await mkdir(join(root, "packages/ui-kit/dist"), { recursive: true });
  await mkdir(join(root, "packages/ui-react/dist"), { recursive: true });
  await writeFile(join(root, "packages/ui-kit/dist/styles.css"), "");
  await writeFile(join(root, "packages/ui-react/dist/styles.css"), "body{color:ink}");
  expect(() => verifyCaptureStylesheets(root), "EMPTY_STYLESHEET_REFUSED").toThrow(
    "packages/ui-kit/dist/styles.css (empty or not a regular file)",
  );
  await writeFile(join(root, "packages/ui-kit/dist/styles.css"), ":root{--bk-ink:#000}");
  expect(() => verifyCaptureStylesheets(root)).not.toThrow();
});

test("runRasterPairs isolates pairs, respects bounded concurrency, orders observations deterministically and retains them on failure", async () => {
  expect(parseRasterConcurrency(undefined)).toBe(DEFAULT_RASTER_CONCURRENCY);
  expect(parseRasterConcurrency("3")).toBe(3);
  for (const invalid of ["0", "-1", "5", "abc", "2.5"]) {
    expect(() => parseRasterConcurrency(invalid), `INVALID:${invalid}`).toThrow(
      "BRAIN_RASTER_CONCURRENCY",
    );
  }

  let active = 0;
  let peak = 0;
  const priorFiles = new Set<string>();
  const writtenSnapshots: Array<Array<{ index: number; pair: number; history: string }>> = [];
  const { comparisons, observations } = await runRasterPairs<
    { index: number; pair: number; history: string },
    { pair: number; exact: number }
  >({
    pairCount: 6,
    concurrency: 3,
    async runHistory({ pair, history, index, recordObservation, nextPriorPaintFile }) {
      active++;
      peak = Math.max(peak, active);
      try {
        // Stagger timings out of order to prove deterministic final ordering.
        await Bun.sleep((6 - pair) * 3 + (history === "first" ? 2 : 0));
        if (history === "second") {
          const filename = nextPriorPaintFile();
          expect(filename).toBe(priorPaintFilename(pair, 0));
          expect(priorFiles.has(filename), "UNIQUE_PRIOR_PAINT_FILE").toBe(false);
          priorFiles.add(filename);
        }
        await recordObservation({ index, pair, history });
      } finally {
        active--;
      }
    },
    async comparePair(pair) {
      return { pair, exact: 6 };
    },
    async writeObservations(items) {
      writtenSnapshots.push([...items]);
    },
  });

  expect(peak, "BOUNDED_CONCURRENCY_OBSERVED").toBeGreaterThan(1);
  expect(peak, "BOUNDED_CONCURRENCY_NOT_EXCEEDED").toBeLessThanOrEqual(3);
  expect(priorFiles.size, "ONE_UNIQUE_PRIOR_PAINT_PER_PAIR").toBe(6);
  expect(
    comparisons.map((item) => item.pair),
    "DETERMINISTIC_PAIR_ORDER",
  ).toEqual([0, 1, 2, 3, 4, 5]);
  expect(
    observations.map((item) => item.index),
    "DETERMINISTIC_OBSERVATION_ORDER",
  ).toEqual(Array.from({ length: 12 }, (_, index) => index));
  expect(writtenSnapshots.at(-1)?.length).toBe(12);

  // Failure retains all recorded observations up to the failing pair.
  let retainedOnFailure: Array<{ index: number }> = [];
  await expect(
    runRasterPairs<{ index: number }, number>({
      pairCount: 4,
      concurrency: 2,
      async runHistory({ pair, history, index, recordObservation }) {
        await recordObservation({ index });
        if (pair === 1 && history === "second") throw new Error("pair-1 pixel mismatch");
      },
      async comparePair(pair) {
        return pair;
      },
      async writeObservations(items) {
        retainedOnFailure = [...items];
      },
    }),
  ).rejects.toThrow("pair-1 pixel mismatch");
  expect(retainedOnFailure.length, "FAILURE_OBSERVATIONS_RETAINED").toBeGreaterThanOrEqual(2);
});

test("container capture entrypoints bundle cleanly for node without Bun-only host imports", async () => {
  const out = await makeTemp("odysseus-capture-bundle-");
  const [inside, raster] = await Promise.all([
    Bun.build({
      entrypoints: [resolve(ROOT, "scripts/captures/inside.ts")],
      target: "node",
      external: ["playwright"],
      outdir: out,
      naming: "inside.mjs",
    }),
    Bun.build({
      entrypoints: [resolve(ROOT, "scripts/captures/raster-regression.ts")],
      target: "node",
      external: ["playwright"],
      outdir: out,
      naming: "raster.mjs",
    }),
  ]);
  expect(inside.success, inside.logs.join("; ")).toBe(true);
  expect(raster.success, raster.logs.join("; ")).toBe(true);
  // Neither node bundle may pull in Bun-only fingerprint hashing from scripts/build-fingerprint.ts.
  for (const name of ["inside.mjs", "raster.mjs"]) {
    const code = await readFile(join(out, name), "utf8");
    expect(code, `NO_BUN_HASH_IN_${name}`).not.toContain("Bun.hash.xxHash3");
  }
});

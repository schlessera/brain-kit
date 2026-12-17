import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";
import {
  NATIVE_IMAGE_DOCKERFILE,
  NATIVE_IMAGE_MANIFEST_FILE,
  NATIVE_IMAGE_TAG,
  NATIVE_IMAGE_TAR_FILE,
  nativeImageInputs,
  prepareNativeImage,
  verifyCachedImage,
} from "../native-image-cache";

const ROOT = resolve(import.meta.dir, "../..");
const tempDir = tempDirs();

function makeDockerfileFixture(content: string): string {
  const root = tempDir("odysseus-native-image-");
  mkdirSync(join(root, "scripts/native-proof"), { recursive: true });
  writeFileSync(join(root, NATIVE_IMAGE_DOCKERFILE), content);
  return root;
}

const PINNED_DOCKERFILE =
  "FROM ubuntu@sha256:" + "a".repeat(64) + "\nRUN echo odysseus-native-proof\n";

test("nativeImageInputs hashes the real Dockerfile and refuses unpinned bases or build-context copies", () => {
  const real = nativeImageInputs(ROOT, "linux", "x64");
  expect(real.image).toBe(NATIVE_IMAGE_TAG);
  expect(real.dockerfileSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(real.key).toBe(`native-runtime-image-v1-linux-x64-${real.dockerfileSha256}`);

  const changedRoot = makeDockerfileFixture(PINNED_DOCKERFILE + "# tweak\n");
  const baseRoot = makeDockerfileFixture(PINNED_DOCKERFILE);
  expect(nativeImageInputs(changedRoot, "linux", "x64").key).not.toBe(
    nativeImageInputs(baseRoot, "linux", "x64").key,
  );

  const unpinned = makeDockerfileFixture("FROM ubuntu:24.04\nRUN true\n");
  expect(() => nativeImageInputs(unpinned, "linux", "x64"), "UNPINNED_FROM_REFUSED").toThrow(
    "must pin its base image by @sha256 digest",
  );

  const withCopy = makeDockerfileFixture(PINNED_DOCKERFILE + "COPY fixture.py /fixture.py\n");
  expect(() => nativeImageInputs(withCopy, "linux", "x64"), "UNHASHED_COPY_REFUSED").toThrow(
    "adds build-context files not hashed",
  );
});

test("prepareNativeImage saves verified archives on miss, loads them on hit, and fails closed to rebuild on mismatch", async () => {
  const root = makeDockerfileFixture(PINNED_DOCKERFILE);
  const cacheDir = join(root, "cache");
  const builtImageId = "sha256:" + "1".repeat(64);
  const rebuiltImageId = "sha256:" + "2".repeat(64);
  const commands: string[][] = [];
  let loadedId = "";
  let buildCount = 0;

  const deps = {
    platform: "linux",
    arch: "x64",
    async run(argv: string[]) {
      commands.push(argv);
      if (argv[1] === "build") {
        buildCount++;
        loadedId = buildCount === 1 ? builtImageId : rebuiltImageId;
        return { exitCode: 0, stdout: "built\n", stderr: "" };
      }
      if (argv[1] === "load") {
        loadedId = builtImageId;
        return { exitCode: 0, stdout: "Loaded image\n", stderr: "" };
      }
      if (argv[1] === "image" && argv[2] === "inspect") {
        return { exitCode: 0, stdout: loadedId + "\n", stderr: "" };
      }
      throw new Error(`Unexpected command: ${argv.join(" ")}`);
    },
    async saveArchive(_image: string, outputPath: string) {
      writeFileSync(outputPath, `odysseus-archive-${buildCount}`);
    },
  };

  // 1. Cold cache miss: builds once, saves verified archive + manifest.
  const miss = await prepareNativeImage(root, cacheDir, deps);
  expect(miss.outcome, "COLD_CACHE_MISS_BUILDS").toBe("miss");
  expect(miss.imageId).toBe(builtImageId);
  expect(buildCount).toBe(1);
  expect(existsSync(join(cacheDir, NATIVE_IMAGE_MANIFEST_FILE))).toBe(true);
  expect(existsSync(join(cacheDir, NATIVE_IMAGE_TAR_FILE))).toBe(true);

  // 2. Warm cache hit: verifies manifest + tar SHA-256, runs docker load, skips docker build.
  commands.length = 0;
  const hit = await prepareNativeImage(root, cacheDir, deps);
  expect(hit.outcome, "WARM_CACHE_HIT_LOADS_WITHOUT_BUILD").toBe("hit");
  expect(hit.imageId).toBe(builtImageId);
  expect(buildCount).toBe(1);
  expect(commands.some((argv) => argv[1] === "build")).toBe(false);
  expect(commands.some((argv) => argv[1] === "load")).toBe(true);

  // 3. Tampered/corrupt archive bytes: fails closed, deletes bad cache, rebuilds cleanly.
  writeFileSync(join(cacheDir, NATIVE_IMAGE_TAR_FILE), "odysseus-corrupted");
  const checkCorrupt = await verifyCachedImage(cacheDir, nativeImageInputs(root, "linux", "x64"));
  expect(checkCorrupt.ok, "CORRUPT_TAR_DETECTED").toBe(false);
  commands.length = 0;
  const fallback = await prepareNativeImage(root, cacheDir, deps);
  expect(fallback.outcome, "CORRUPT_CACHE_FALLS_BACK_TO_REBUILD").toBe("fallback");
  expect(fallback.fallbackReason).toContain("mismatch");
  expect(fallback.imageId).toBe(rebuiltImageId);
  expect(buildCount).toBe(2);
  expect(
    commands.some((argv) => argv[1] === "load"),
    "CORRUPT_TAR_NEVER_LOADED",
  ).toBe(false);
  expect(commands.some((argv) => argv[1] === "build")).toBe(true);

  // 4. Loaded imageId mismatch: refuses mismatched loaded image and rebuilds cleanly.
  const manifest = JSON.parse(readFileSync(join(cacheDir, NATIVE_IMAGE_MANIFEST_FILE), "utf8"));
  expect(manifest.imageId).toBe(rebuiltImageId);
  const wrongIdFallback = await prepareNativeImage(root, cacheDir, {
    ...deps,
    async run(argv) {
      if (argv[1] === "load") {
        loadedId = "sha256:" + "9".repeat(64);
        return { exitCode: 0, stdout: "Loaded wrong image\n", stderr: "" };
      }
      return deps.run(argv);
    },
  });
  expect(wrongIdFallback.outcome, "IMAGE_ID_MISMATCH_REBUILDS").toBe("fallback");
  expect(wrongIdFallback.fallbackReason).toContain("loaded image ID mismatch");
});

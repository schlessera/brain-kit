/**
 * Content-addressed cache for `brain-kit-native-runtime:1`
 * (docs/decisions/native-runtime-image-cache.md).
 *
 * Keys the cached Docker archive solely by the SHA-256 of
 * `scripts/native-proof/Dockerfile` plus platform/arch/schema version, verifies
 * the restored manifest, tar SHA-256 and loaded image ID, and fails closed to a
 * fresh local `docker build` on any miss or integrity mismatch.
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const NATIVE_IMAGE_TAG = "brain-kit-native-runtime:1";
export const NATIVE_IMAGE_DOCKERFILE = "scripts/native-proof/Dockerfile";
export const NATIVE_IMAGE_CONTEXT = "scripts/native-proof";
export const NATIVE_IMAGE_CACHE_DIR = "tmp/native-runtime-image-cache";
export const NATIVE_IMAGE_CACHE_VERSION = 1;
export const NATIVE_IMAGE_TAR_FILE = "image.tar.gz";
export const NATIVE_IMAGE_MANIFEST_FILE = "manifest.json";

const SHA256_HEX = /^[a-f0-9]{64}$/;
const IMAGE_ID_HEX = /^sha256:[a-f0-9]{64}$/;
const PINNED_FROM = /^\s*FROM\s+\S+@sha256:[a-f0-9]{64}(?:\s+AS\s+\S+)?\s*$/im;
const CONTEXT_COPY = /^\s*(?:COPY|ADD)\s+/im;

export interface NativeImageInputs {
  version: number;
  image: string;
  platform: string;
  arch: string;
  dockerfileSha256: string;
  key: string;
}

export interface NativeImageCacheManifest {
  version: number;
  image: string;
  platform: string;
  arch: string;
  dockerfileSha256: string;
  key: string;
  imageId: string;
  tarSha256: string;
  tarBytes: number;
}

export interface NativeImageCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface NativeImageDeps {
  platform?: string;
  arch?: string;
  run?: (argv: string[], options?: { cwd?: string }) => Promise<NativeImageCommandResult>;
  saveArchive?: (image: string, outputPath: string) => Promise<void>;
}

/** Hash `scripts/native-proof/Dockerfile` and verify its inputs remain self-contained and digest-pinned. */
export function nativeImageInputs(
  root: string,
  platform: string = process.platform,
  arch: string = process.arch,
): NativeImageInputs {
  const dockerfilePath = join(root, NATIVE_IMAGE_DOCKERFILE);
  const bytes = readFileSync(dockerfilePath);
  const text = bytes.toString("utf8");
  if (!PINNED_FROM.test(text)) {
    throw new Error(
      `${NATIVE_IMAGE_DOCKERFILE} must pin its base image by @sha256 digest before caching`,
    );
  }
  if (CONTEXT_COPY.test(text)) {
    throw new Error(
      `${NATIVE_IMAGE_DOCKERFILE} adds build-context files not hashed by nativeImageInputs; include them in the cache key before caching`,
    );
  }
  const dockerfileSha256 = createHash("sha256").update(bytes).digest("hex");
  const key = `native-runtime-image-v${NATIVE_IMAGE_CACHE_VERSION}-${platform}-${arch}-${dockerfileSha256}`;
  return {
    version: NATIVE_IMAGE_CACHE_VERSION,
    image: NATIVE_IMAGE_TAG,
    platform,
    arch,
    dockerfileSha256,
    key,
  };
}

/** Stream-hash a file with SHA-256 without buffering the full archive in memory. */
export async function sha256File(path: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buffer.byteLength;
      hash.update(buffer);
    });
    stream.on("error", rejectHash);
    stream.on("end", resolveHash);
  });
  return { sha256: hash.digest("hex"), bytes };
}

/** Verify the restored cache directory's manifest and archive checksum against the live Dockerfile inputs. */
export async function verifyCachedImage(
  cacheDir: string,
  expected: NativeImageInputs,
): Promise<
  { ok: true; manifest: NativeImageCacheManifest; tarPath: string } | { ok: false; reason: string }
> {
  const manifestPath = join(cacheDir, NATIVE_IMAGE_MANIFEST_FILE);
  const tarPath = join(cacheDir, NATIVE_IMAGE_TAR_FILE);
  if (!existsSync(manifestPath) || !existsSync(tarPath)) {
    return { ok: false, reason: "cache miss: manifest or archive absent" };
  }
  let parsed: Partial<NativeImageCacheManifest>;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<NativeImageCacheManifest>;
  } catch {
    return { ok: false, reason: "corrupt cache manifest JSON" };
  }
  if (
    parsed.version !== expected.version ||
    parsed.image !== expected.image ||
    parsed.platform !== expected.platform ||
    parsed.arch !== expected.arch ||
    parsed.dockerfileSha256 !== expected.dockerfileSha256 ||
    parsed.key !== expected.key ||
    typeof parsed.imageId !== "string" ||
    !IMAGE_ID_HEX.test(parsed.imageId) ||
    typeof parsed.tarSha256 !== "string" ||
    !SHA256_HEX.test(parsed.tarSha256) ||
    typeof parsed.tarBytes !== "number" ||
    !Number.isSafeInteger(parsed.tarBytes) ||
    parsed.tarBytes <= 0
  ) {
    return { ok: false, reason: "cache manifest does not match current Dockerfile inputs" };
  }
  let stat;
  try {
    stat = statSync(tarPath);
  } catch {
    return { ok: false, reason: "cached archive unreadable" };
  }
  if (!stat.isFile() || stat.size !== parsed.tarBytes) {
    return {
      ok: false,
      reason: `cached archive size mismatch (${stat.size} !== ${parsed.tarBytes})`,
    };
  }
  const actual = await sha256File(tarPath);
  if (actual.sha256 !== parsed.tarSha256 || actual.bytes !== parsed.tarBytes) {
    return { ok: false, reason: "cached archive SHA-256 mismatch" };
  }
  return { ok: true, manifest: parsed as NativeImageCacheManifest, tarPath };
}

async function defaultRun(
  argv: string[],
  options?: { cwd?: string },
): Promise<NativeImageCommandResult> {
  const child = Bun.spawn(argv, {
    cwd: options?.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function defaultSaveArchive(image: string, outputPath: string): Promise<void> {
  // Fast gzip (-1) cuts transfer size ~60% with minimal CPU overhead.
  const child = Bun.spawn(
    [
      "bash",
      "-c",
      'set -euo pipefail; docker save "$1" | gzip -1 > "$2"',
      "save-native-image",
      image,
      outputPath,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) {
    throw new Error(`Failed to save native runtime image archive (${exitCode}): ${stderr.trim()}`);
  }
}

export interface NativeImagePrepareReceipt {
  outcome: "hit" | "miss" | "fallback";
  fallbackReason: string | null;
  image: string;
  key: string;
  dockerfileSha256: string;
  imageId: string;
  tarBytes: number;
  elapsedSeconds: number;
}

/**
 * Load a verified cached `brain-kit-native-runtime:1` archive or fail closed to
 * a clean local `docker build` and persist a verified archive for the cache save.
 */
export async function prepareNativeImage(
  root: string,
  cacheDir: string,
  deps: NativeImageDeps = {},
): Promise<NativeImagePrepareReceipt> {
  const started = performance.now();
  const run = deps.run ?? defaultRun;
  const saveArchive = deps.saveArchive ?? defaultSaveArchive;
  const expected = nativeImageInputs(root, deps.platform, deps.arch);
  const cached = await verifyCachedImage(cacheDir, expected);
  let fallbackReason: string | null = null;

  if (cached.ok) {
    const loaded = await run(["docker", "load", "--input", cached.tarPath], { cwd: root });
    if (loaded.exitCode === 0) {
      const inspected = await run(
        ["docker", "image", "inspect", "--format", "{{.Id}}", expected.image],
        { cwd: root },
      );
      const actualId = inspected.stdout.trim();
      if (inspected.exitCode === 0 && actualId === cached.manifest.imageId) {
        const receipt: NativeImagePrepareReceipt = {
          outcome: "hit",
          fallbackReason: null,
          image: expected.image,
          key: expected.key,
          dockerfileSha256: expected.dockerfileSha256,
          imageId: actualId,
          tarBytes: cached.manifest.tarBytes,
          elapsedSeconds: (performance.now() - started) / 1000,
        };
        console.log(`BRAIN_NATIVE_IMAGE_CACHE ${JSON.stringify(receipt)}`);
        return receipt;
      }
      fallbackReason = `loaded image ID mismatch (expected ${cached.manifest.imageId}, got ${actualId || "none"})`;
    } else {
      fallbackReason = `docker load failed (${loaded.exitCode}): ${loaded.stderr.trim()}`;
    }
  } else if (!cached.reason.startsWith("cache miss:")) {
    fallbackReason = cached.reason;
  }

  if (fallbackReason) {
    console.error(
      `Native runtime image cache refused (${fallbackReason}); rebuilding ${expected.image} from ${NATIVE_IMAGE_DOCKERFILE}.`,
    );
  }
  // Remove any partial or rejected cache files before rebuilding.
  rmSync(join(cacheDir, NATIVE_IMAGE_MANIFEST_FILE), { force: true });
  rmSync(join(cacheDir, NATIVE_IMAGE_TAR_FILE), { force: true });

  const built = await run(
    [
      "docker",
      "build",
      "--file",
      NATIVE_IMAGE_DOCKERFILE,
      "--tag",
      expected.image,
      NATIVE_IMAGE_CONTEXT,
    ],
    { cwd: root },
  );
  if (built.stdout) process.stdout.write(built.stdout);
  if (built.stderr) process.stderr.write(built.stderr);
  if (built.exitCode !== 0) {
    throw new Error(`Native runtime image build failed (${built.exitCode})`);
  }
  const inspected = await run(
    ["docker", "image", "inspect", "--format", "{{.Id}}", expected.image],
    { cwd: root },
  );
  const imageId = inspected.stdout.trim();
  if (inspected.exitCode !== 0 || !IMAGE_ID_HEX.test(imageId)) {
    throw new Error(`Cannot inspect built ${expected.image} ID: ${inspected.stderr.trim()}`);
  }

  mkdirSync(cacheDir, { recursive: true });
  const tarPath = join(cacheDir, NATIVE_IMAGE_TAR_FILE);
  const tmpTarPath = `${tarPath}.writing`;
  const manifestPath = join(cacheDir, NATIVE_IMAGE_MANIFEST_FILE);
  const tmpManifestPath = `${manifestPath}.writing`;
  try {
    await saveArchive(expected.image, tmpTarPath);
    const { sha256: tarSha256, bytes: tarBytes } = await sha256File(tmpTarPath);
    if (tarBytes <= 0) throw new Error("Saved native runtime image archive is empty");
    renameSync(tmpTarPath, tarPath);
    const manifest: NativeImageCacheManifest = {
      ...expected,
      imageId,
      tarSha256,
      tarBytes,
    };
    writeFileSync(tmpManifestPath, JSON.stringify(manifest, null, 2) + "\n");
    renameSync(tmpManifestPath, manifestPath);
    const receipt: NativeImagePrepareReceipt = {
      outcome: fallbackReason ? "fallback" : "miss",
      fallbackReason,
      image: expected.image,
      key: expected.key,
      dockerfileSha256: expected.dockerfileSha256,
      imageId,
      tarBytes,
      elapsedSeconds: (performance.now() - started) / 1000,
    };
    console.log(`BRAIN_NATIVE_IMAGE_CACHE ${JSON.stringify(receipt)}`);
    return receipt;
  } catch (error) {
    rmSync(tmpTarPath, { force: true });
    rmSync(tmpManifestPath, { force: true });
    rmSync(manifestPath, { force: true });
    rmSync(tarPath, { force: true });
    throw error;
  }
}

if (import.meta.main) {
  try {
    const root = resolve(import.meta.dir, "..");
    const [command, cacheDir, ...rest] = process.argv.slice(2);
    if (command === "key" && !cacheDir && !rest.length) {
      const inputs = nativeImageInputs(root);
      console.log(`key=${inputs.key}`);
      console.log(`dockerfile_sha256=${inputs.dockerfileSha256}`);
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(
          process.env.GITHUB_OUTPUT,
          `key=${inputs.key}\ndockerfile_sha256=${inputs.dockerfileSha256}\n`,
        );
      }
    } else if (command === "prepare" && cacheDir && !rest.length) {
      await prepareNativeImage(root, resolve(root, cacheDir));
    } else {
      console.error("usage: bun scripts/native-image-cache.ts <key|prepare <cache-dir>>");
      process.exit(2);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

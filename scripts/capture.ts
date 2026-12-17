import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, relative, resolve } from "node:path";
import { readCatalogue, type Viewport } from "./captures/catalogue.ts";
import { readFontLock, verifyFontCache } from "./captures/fonts.ts";
import { verifyPrebuiltWorkspace } from "./captures/prebuilt.ts";
import { prepareFontCache } from "./captures/prepare-fonts.ts";
import {
  hashTree,
  outputDirectory,
  resolveBrowserPin,
  sha256,
  sourceProvenance,
} from "./captures/provenance.ts";
import type { CaptureJob } from "./captures/inside.ts";

const root = resolve(import.meta.dir, "..");

function argumentsFor(argv: string[]): {
  ids: string[];
  all: boolean;
  list: boolean;
  fonts: boolean;
  out: string;
  cache?: string;
  theme?: "dark" | "light";
  viewport?: Viewport;
} {
  const result: ReturnType<typeof argumentsFor> = {
    ids: [],
    all: false,
    list: false,
    fonts: false,
    out: "tmp/feature-captures",
  };
  for (let at = 0; at < argv.length; at++) {
    const argument = argv[at];
    if (["--all", "--list", "--prepare-fonts"].includes(argument)) {
      if (argument === "--all") result.all = true;
      else if (argument === "--list") result.list = true;
      else result.fonts = true;
      continue;
    }
    const [name, inline] = argument.split("=", 2);
    if (!["--id", "--out", "--font-cache", "--theme", "--viewport"].includes(name))
      throw new Error(`Unknown capture argument: ${argument}`);
    const value = inline ?? argv[++at];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
    if (name === "--id") result.ids.push(...value.split(",").filter(Boolean));
    if (name === "--out") result.out = value;
    if (name === "--font-cache") result.cache = resolve(root, value);
    if (name === "--theme") {
      if (value !== "dark" && value !== "light")
        throw new Error("Capture theme must be dark or light");
      result.theme = value;
    }
    if (name === "--viewport") {
      const match = /^(\d+)x(\d+)$/.exec(value);
      if (!match || Number(match[1]) < 200 || Number(match[2]) < 200)
        throw new Error("Capture viewport must be WIDTHxHEIGHT, at least 200x200");
      result.viewport = { width: Number(match[1]), height: Number(match[2]) };
    }
  }
  if (result.all && result.ids.length) throw new Error("Choose --all or selected --id values");
  if (result.list && result.fonts) throw new Error("Choose --list or --prepare-fonts");
  return result;
}

async function command(argv: string[], cwd = root): Promise<void> {
  const child = Bun.spawn(argv, {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "ignore",
  });
  if ((await child.exited) !== 0)
    throw new Error(`Capture command failed: ${argv.slice(0, 3).join(" ")}`);
}

export function captureRenderArgs(
  root: string,
  cache: string,
  staging: string,
  bun: string,
  image: string,
  runnerDirectory: string,
): string[] {
  return [
    "docker",
    "run",
    "--rm",
    "--network=none",
    "--read-only",
    "--ipc=host",
    "--user",
    `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    "--tmpfs",
    "/tmp:rw,exec,nosuid,mode=1777",
    "-v",
    `${root}:/repo:ro`,
    "-v",
    `${cache}:/fonts:ro`,
    "-v",
    `${dirname(staging)}:/captures`,
    "--env",
    `BRAIN_CAPTURE_RUN=${basename(staging)}`,
    "-v",
    `${bun}:/capture-bun:ro`,
    "-v",
    `${bun}:/usr/local/bin/bun:ro`,
    "-v",
    `${bun}:/usr/local/bin/bunx:ro`,
    "-w",
    "/repo",
    image,
    "node",
    `/repo/${relative(root, runnerDirectory)}/inside.mjs`,
  ];
}

export interface CaptureDestination {
  out: string;
  skipStorybookChecks?: boolean;
}

export interface CaptureSessionOptions {
  root?: string;
  ids: string[];
  destinations: CaptureDestination[];
  cache?: string;
  theme?: "dark" | "light";
  viewport?: Viewport;
  prebuilt?: boolean;
}

/**
 * Build workspace/Storybook once under the checkout lock, then execute one or
 * more isolated read-only capture containers concurrently against the verified
 * static build and publish each destination atomically.
 */
export async function executeCaptures(options: CaptureSessionOptions): Promise<{
  storybook_build_sha256: string;
  destinations: string[];
}> {
  const sessionRoot = options.root ?? root;
  if (!options.destinations.length) throw new Error("Capture session requires at least one target");
  const catalogue = await readCatalogue(sessionRoot);
  const { hash: fontLockHash, lock } = await readFontLock(sessionRoot);
  const cache = options.cache ?? resolve(tmpdir(), "brain-kit-feature-capture-fonts", fontLockHash);
  const ids = options.ids.length
    ? [...new Set(options.ids)]
    : [...catalogue.recipes, ...catalogue.demo_sequences, ...catalogue.harness_requirements].map(
        (entry) => entry.id,
      );
  const known = new Set(
    [...catalogue.recipes, ...catalogue.demo_sequences, ...catalogue.harness_requirements].map(
      (entry) => entry.id,
    ),
  );
  for (const id of ids)
    if (!known.has(id)) throw new Error(`${id}: unknown approved capture ID; use --list`);
  try {
    await verifyFontCache(sessionRoot, cache);
  } catch (error) {
    throw new Error(`${ids.join(", ")}: ${(error as Error).message}`);
  }
  const pin = await resolveBrowserPin(sessionRoot);
  const outputs = await Promise.all(
    options.destinations.map((destination) => outputDirectory(sessionRoot, destination.out)),
  );
  await mkdir(resolve(sessionRoot, "tmp"), { recursive: true });
  const lockDirectory = resolve(sessionRoot, "tmp/.feature-capture-lock");
  try {
    await mkdir(lockDirectory);
  } catch {
    throw new Error(
      "Another capture owns this checkout’s build; finish it before capturing again. If it was interrupted, remove tmp/.feature-capture-lock after verifying no capture is running.",
    );
  }
  const stagings: string[] = [];
  const publications: string[] = [];
  let runnerDirectory: string | undefined;
  try {
    await writeFile(
      resolve(lockDirectory, "owner.json"),
      JSON.stringify({ pid: process.pid }) + "\n",
    );
    const share = resolve(sessionRoot, "tmp", "capture-share");
    await mkdir(share, { recursive: true });
    for (const output of outputs) {
      stagings.push(await mkdtemp(resolve(share, ".capture-")));
      publications.push(await mkdtemp(resolve(output, ".capture-publication-")));
    }
    runnerDirectory = await mkdtemp(resolve(sessionRoot, "tmp/.capture-runner-"));
    let image: Array<{ Id: string; RepoDigests?: string[] }>;
    try {
      image = JSON.parse(
        execFileSync("docker", ["image", "inspect", pin.image], { encoding: "utf8" }),
      );
    } catch {
      await command(["docker", "pull", pin.image], sessionRoot);
      image = JSON.parse(
        execFileSync("docker", ["image", "inspect", pin.image], { encoding: "utf8" }),
      );
    }
    const bun = await realpath(process.execPath);
    // Build and render with the same image's Node. The actual Bun binary is a
    // separately recorded input, needed by the existing build and runtime harnesses.
    const buildInImage = [
      "docker",
      "run",
      "--rm",
      "--network=none",
      "--user",
      `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
      "-v",
      `${sessionRoot}:/repo`,
      "-v",
      `${bun}:/usr/local/bin/bun:ro`,
      "-v",
      `${bun}:/usr/local/bin/bunx:ro`,
      "-w",
      "/repo",
      pin.image,
    ];
    const beforeBuild = await sourceProvenance(sessionRoot);
    const usePrebuilt = options.prebuilt ?? process.env.BRAIN_CAPTURE_PREBUILT === "1";
    if (usePrebuilt) {
      verifyPrebuiltWorkspace(sessionRoot);
    } else {
      await command([...buildInImage, "bun", "run", "build"], sessionRoot);
    }
    await command(
      [...buildInImage, "bun", "run", "--cwd", "packages/ui-kit", "build-storybook"],
      sessionRoot,
    );
    const source = await sourceProvenance(sessionRoot);
    if (source.inputs_sha256 !== beforeBuild.inputs_sha256)
      throw new Error("Capture source changed while building; rerun from settled source");
    const buildHash = await hashTree(sessionRoot, "packages/ui-kit/storybook-static");
    const needsRuntimeClient = ids.includes("approval-roundtrip");
    const [bundled, clientBundled] = await Promise.all([
      Bun.build({
        entrypoints: [resolve(sessionRoot, "scripts/captures/inside.ts")],
        target: "node",
        external: ["playwright"],
        outdir: runnerDirectory,
        naming: "inside.mjs",
      }),
      needsRuntimeClient
        ? Bun.build({
            entrypoints: [resolve(sessionRoot, "scripts/captures/runtime-client.ts")],
            target: "browser",
            outdir: runnerDirectory,
            naming: "client.js",
          })
        : Promise.resolve(undefined),
    ]);
    if (!bundled.success)
      throw new Error(`Capture runner build failed: ${bundled.logs.join("; ")}`);
    if (clientBundled && !clientBundled.success)
      throw new Error(`Capture client build failed: ${clientBundled.logs.join("; ")}`);
    const clientBundlePath = needsRuntimeClient
      ? `/repo/${relative(sessionRoot, runnerDirectory)}/client.js`
      : undefined;
    const baseProvenance = {
      source,
      catalogue_sha256: sha256(
        await readFile(resolve(sessionRoot, "docs/process/feature-captures.md")),
      ),
      lockfile_sha256: sha256(await readFile(resolve(sessionRoot, "bun.lock"))),
      storybook_build_sha256: buildHash,
      runner_bundle_sha256: sha256(await readFile(resolve(runnerDirectory, "inside.mjs"))),
      browser_image: {
        reference: pin.image,
        image_id: image[0].Id,
        repo_digests: image[0].RepoDigests ?? [],
      },
      playwright_version: pin.playwright,
      bun: { version: Bun.version, binary_sha256: sha256(await readFile(bun)) },
      fonts: {
        lock_sha256: fontLockHash,
        stylesheet_sha256: lock.stylesheet.sha256,
        assets: lock.assets,
        notices: lock.licenses,
      },
      locale: catalogue.environment.locale,
      timezone: catalogue.environment.timezone,
      device_scale_factor: catalogue.environment.device_scale_factor,
      reduced_motion: catalogue.environment.reduced_motion,
    };
    await Promise.all(
      options.destinations.map((destination, index) => {
        const job: CaptureJob = {
          ids,
          ...(options.theme ? { theme: options.theme } : {}),
          ...(options.viewport ? { viewport: options.viewport } : {}),
          ...(destination.skipStorybookChecks ? { skip_storybook_checks: true } : {}),
          ...(clientBundlePath ? { client_bundle_path: clientBundlePath } : {}),
          provenance: baseProvenance,
        };
        return writeFile(resolve(stagings[index]!, "capture-job.json"), JSON.stringify(job) + "\n");
      }),
    );
    await Promise.all(
      stagings.map((staging) =>
        command(
          captureRenderArgs(sessionRoot, cache, staging, bun, pin.image, runnerDirectory!),
          sessionRoot,
        ),
      ),
    );
    if ((await sourceProvenance(sessionRoot)).inputs_sha256 !== source.inputs_sha256)
      throw new Error("Capture source changed while rendering; outputs were not accepted");
    if ((await hashTree(sessionRoot, "packages/ui-kit/storybook-static")) !== buildHash)
      throw new Error("Storybook static build changed while rendering; outputs were not accepted");
    for (let index = 0; index < outputs.length; index++) {
      const staging = stagings[index]!;
      const publication = publications[index]!;
      const output = outputs[index]!;
      const result = JSON.parse(
        await readFile(resolve(staging, "capture-result.json"), "utf8"),
      ) as {
        artifacts: Array<{
          id: string;
          file: string;
          files: Array<{ file: string }>;
          theme: string;
          viewport: Viewport;
        }>;
      };
      if (
        result.artifacts.length !== ids.length ||
        new Set(result.artifacts.map((entry) => entry.id)).size !== ids.length ||
        result.artifacts.some((entry) => !ids.includes(entry.id) || !entry.files.length)
      )
        throw new Error("Capture runner did not return every selected recipe");
      let previous: { purpose: string; artifacts: unknown[] } = {
        purpose: "brain-kit editorial captures",
        artifacts: [],
      };
      try {
        previous = JSON.parse(await readFile(resolve(output, "manifest.json"), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (previous.purpose !== "brain-kit editorial captures" || !Array.isArray(previous.artifacts))
        throw new Error("Unrecognized editorial capture manifest");
      const replaced = new Set(result.artifacts.map((entry) => entry.file));
      const retained = previous.artifacts.filter(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          !replaced.has((entry as { file: string }).file),
      );
      const manifest = {
        purpose: previous.purpose,
        selected_ids: ids,
        artifacts: [...retained, ...result.artifacts],
      };
      await writeFile(resolve(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
      // Copy to the destination filesystem before the existing atomic publication
      // renames. Explicit output directories may live on a different filesystem.
      for (const entry of result.artifacts)
        for (const file of entry.files)
          await copyFile(resolve(staging, file.file), resolve(publication, file.file));
      await copyFile(resolve(staging, "manifest.json"), resolve(publication, "manifest.json"));
      for (const entry of result.artifacts)
        for (const file of entry.files)
          await rename(resolve(publication, file.file), resolve(output, file.file));
      await rename(resolve(publication, "manifest.json"), resolve(output, "manifest.json"));
    }
    console.log(
      `Captured ${ids.length} selected recipes across ${outputs.length} run(s); each artifact records its own source/environment provenance.`,
    );
    return { storybook_build_sha256: buildHash, destinations: outputs };
  } finally {
    await Promise.all([
      ...stagings.map((staging) => rm(staging, { recursive: true, force: true })),
      ...publications.map((publication) => rm(publication, { recursive: true, force: true })),
      ...(runnerDirectory ? [rm(runnerDirectory, { recursive: true, force: true })] : []),
    ]);
    await rm(lockDirectory, { recursive: true, force: true });
  }
}

async function run(): Promise<void> {
  const options = argumentsFor(process.argv.slice(2));
  const catalogue = await readCatalogue(root);
  const { hash: fontLockHash } = await readFontLock(root);
  const cache = options.cache ?? resolve(tmpdir(), "brain-kit-feature-capture-fonts", fontLockHash);
  if (options.list) {
    for (const entry of catalogue.recipes)
      console.log(`${entry.id}\tstill\t${entry.theme}\t${entry.output}`);
    for (const entry of catalogue.demo_sequences)
      console.log(`${entry.id}\tdemo\t${entry.theme}\t${entry.output}`);
    for (const entry of catalogue.harness_requirements)
      console.log(`${entry.id}\truntime\t${entry.theme}\t${entry.outputs.join(",")}`);
    return;
  }
  if (options.fonts) {
    await prepareFontCache(root, cache);
    console.log(`Pinned font inputs and original notices verified (${fontLockHash})`);
    return;
  }
  await executeCaptures({
    root,
    ids: options.ids,
    destinations: [{ out: options.out }],
    cache,
    theme: options.theme,
    viewport: options.viewport,
  });
}

if (import.meta.main)
  run().catch((error) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });

/** Host-only native producer: its children never inherit the browser's mounts. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { diagramSourceDomains, materializeDiagramExportSource } from "./diagram-export-source.mjs";
import {
  diagramInstallationIdentity,
  diagramRuntimePackages,
} from "./diagram-export-installation.mjs";
export const DIAGRAM_EXPORT_SPEC = "packages/ui-react/tests/browser/diagrams-export.layout.tsx";
/** The two browser configs, relative to `packages/ui-kit`, the directory every browser run starts in. */
export const BROWSER_CONFIG = "../ui-react/vitest.browser.config.ts";
export const ENDURANCE_CONFIG = "../ui-react/vitest.endurance.config.ts";
export const diagramProducerImage = "mcr.microsoft.com/playwright:v1.63.0-noble";
// Qualified Linux x64 manifest reference: Docker launches this exact content.
export const diagramProducerImageIdentity =
  "mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
/** @type {(bytes:string|Uint8Array)=>string} */
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** @returns {{image:string,bun:string,executable:string,bytes:Uint8Array,sha256:string}} */
function diagramProducerRuntime() {
  const bun = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => resolve(dir, "bun"))
    .find((path) => {
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  if (!bun) throw Error("Native diagram producer requires the installed Bun");
  const image = diagramProducerImageIdentity;
  const executable = realpathSync(bun),
    bytes = readFileSync(executable),
    identity = { image, bun: hash(bytes) };
  return { ...identity, executable, bytes, sha256: hash(Buffer.from(JSON.stringify(identity))) };
}
/** Private named volumes carry only audited inputs; no host path is mounted.
 * @param {string} repo
 * @param {string} source
 * @param {{image:string}} runtime
 * @param {{source:string,modules:string,output:string,runtime:string}} volumes
 * @param {string} container
 * @param {string} program
 * @returns {string[]} */
export function diagramNativeDockerArgs(repo, source, runtime, volumes, container, program) {
  return [
    "create",
    "--name",
    container,
    "--pull=never",
    "--read-only",
    "--network=none",
    "--shm-size=256m",
    "--user",
    `${/** @type {()=>number} */ (process.getuid)()}:${/** @type {()=>number} */ (process.getgid)()}`,
    "--tmpfs",
    "/tmp:rw,exec,nosuid,nodev,mode=1777",
    "--mount",
    `type=volume,source=${volumes.source},target=${source},readonly`,
    "--mount",
    `type=volume,source=${volumes.modules},target=${join(repo, "node_modules")},readonly`,
    "--mount",
    `type=volume,source=${volumes.output},target=/proof`,
    "--mount",
    `type=volume,source=${volumes.runtime},target=/native-runtime,readonly`,
    "-w",
    source,
    "-e",
    "HOME=/tmp/home",
    runtime.image,
    "/native-runtime/bun",
    "-e",
    program,
  ];
}
/**
 * @param {string[]} args
 * @param {Omit<import("node:child_process").SpawnSyncOptions,"encoding">} [options]
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function dockerChecked(args, options = {}) {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  });
  if (result.error || result.status !== 0 || result.signal)
    throw Error(
      `Native diagram Docker operation failed (${args[0]}): ${result.error ?? result.signal ?? result.status}\n${result.stderr}\n${result.stdout}`,
    );
  return /** @type {import("node:child_process").SpawnSyncReturns<string>} */ (result);
}
/**
 * @param {string} directory
 * @param {string} volume
 * @param {string} image
 * @param {string} archive
 */
function fillPrivateVolume(directory, volume, image, archive) {
  const out = openSync(archive, "wx");
  try {
    const packed = spawnSync("tar", ["-C", directory, "-cf", "-", "."], {
      stdio: ["ignore", out, "pipe"],
      encoding: "utf8",
    });
    if (packed.error || packed.status !== 0)
      throw Error(`Native diagram input archive failed: ${packed.error ?? packed.stderr}`);
  } finally {
    closeSync(out);
  }
  const input = openSync(archive, "r");
  try {
    dockerChecked(
      [
        "run",
        "--rm",
        "--interactive",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--mount",
        `type=volume,source=${volume},target=/inputs`,
        image,
        "tar",
        "-xf",
        "-",
        "-C",
        "/inputs",
      ],
      { stdio: [input, "pipe", "pipe"] },
    );
  } finally {
    closeSync(input);
  }
}

/**
 * Statically expand browser project specs from the `tests/browser-projects.json` of the two
 * packages that own browser projects, each with globs relative to its package,
 * avoiding a multi-second `vitest list` cold boot on every browser shard.
 * Returns `null` on any missing/malformed manifest, unknown project, empty
 * project, or escaping path so callers fail closed.
 * @param {string} repo
 * @param {readonly string[]} projects
 * @returns {{ project: string; file: string; key: string }[] | null}
 */
export function discoverBrowserSpecsStatic(repo, projects) {
  /** @type {Map<string, { root: string; include?: unknown; exclude?: unknown }>} */
  const entries = new Map();
  for (const owner of ["packages/ui-kit", "packages/ui-react"]) {
    const root = resolve(repo, owner);
    /** @type {{ version?: unknown; projects?: Record<string, { include?: unknown; exclude?: unknown }> }} */
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(resolve(root, "tests/browser-projects.json"), "utf8"));
    } catch {
      return null;
    }
    if (
      !manifest ||
      manifest.version !== 1 ||
      !manifest.projects ||
      typeof manifest.projects !== "object"
    ) {
      return null;
    }
    for (const [name, entry] of Object.entries(manifest.projects)) {
      if (entries.has(name)) return null;
      entries.set(name, { ...entry, root });
    }
  }
  /** @type {(root: string, patterns: readonly string[]) => Set<string>} */
  const expandFiles = (root, patterns) => {
    /** @type {Set<string>} */
    const out = new Set();
    for (const pattern of patterns) {
      for (const match of globSync(pattern, { cwd: root })) {
        const absolute = resolve(root, match);
        if (!statSync(absolute).isFile()) continue;
        out.add(absolute);
      }
    }
    return out;
  };
  /** @type {{ project: string; file: string; key: string }[]} */
  const specs = [];
  for (const project of projects) {
    const entry = entries.get(project);
    if (
      !entry ||
      !Array.isArray(entry.include) ||
      !entry.include.length ||
      entry.include.some((item) => typeof item !== "string" || !item)
    ) {
      return null;
    }
    if (
      entry.exclude !== undefined &&
      (!Array.isArray(entry.exclude) ||
        entry.exclude.some((item) => typeof item !== "string" || !item))
    ) {
      return null;
    }
    const included = expandFiles(entry.root, entry.include);
    const excluded = entry.exclude?.length ? expandFiles(entry.root, entry.exclude) : new Set();
    /** @type {string[]} */
    const files = [];
    for (const absolute of included) {
      if (excluded.has(absolute)) continue;
      const file = relative(repo, absolute).replaceAll("\\", "/");
      if (!file || file.startsWith("../") || file === "..") return null;
      files.push(file);
    }
    if (!files.length) return null;
    files.sort();
    for (const file of files) specs.push({ project, file, key: `${project}::${file}` });
  }
  return specs;
}

/**
 * Determine which requested `diagrams-*` projects actually execute
 * `diagrams-export.layout.tsx` for this invocation (#5181).
 *
 * Fails closed: any unreadable plan, missing or malformed project manifest,
 * unknown or empty project, missing cost table, ambiguous filter, or invalid
 * shard falls back to all requested `diagrams-*` projects so the producer is
 * never skipped without positive proof of zero assigned diagram-export specs.
 * @param {string} repo
 * @param {readonly string[]} projects
 * @param {{ shardArg?: string; filters?: readonly string[]; repeatPlan?: string }} [options]
 * @returns {Promise<string[]>}
 */
export async function selectDiagramExportProjects(repo, projects, options = {}) {
  const diagramProjects = [
    ...new Set(projects.filter((name) => name.startsWith("diagrams-"))),
  ].sort();
  if (!diagramProjects.length) return [];
  const { shardArg, filters = [], repeatPlan } = options;
  // Unsharded, unfiltered runs always execute every spec in every selected project.
  if (!repeatPlan && !shardArg && !filters.length) return diagramProjects;
  if (repeatPlan) {
    try {
      const plan = JSON.parse(readFileSync(resolve(repo, repeatPlan), "utf8"));
      if (
        !plan ||
        !Array.isArray(plan.pairs) ||
        plan.pairs.some(
          /** @param {unknown} p */ (p) =>
            !p ||
            typeof p !== "object" ||
            typeof (/** @type {{project?:unknown}} */ (p).project) !== "string" ||
            typeof (/** @type {{file?:unknown}} */ (p).file) !== "string",
        )
      ) {
        return diagramProjects;
      }
      return [
        ...new Set(
          /** @type {{project:string,file:string}[]} */ (plan.pairs)
            .filter(
              (pair) => diagramProjects.includes(pair.project) && pair.file === DIAGRAM_EXPORT_SPEC,
            )
            .map((pair) => pair.project),
        ),
      ].sort();
    } catch {
      return diagramProjects;
    }
  }
  try {
    // Filtered runs without sharding only need to know whether any filter could
    // match `DIAGRAM_EXPORT_SPEC`. Vitest's `filterFiles` compares a lowercased
    // filter, and the filter resolved against the ui-kit root, as substrings of
    // the spec path relative to that root, and accepts an absolute prefix. Any
    // filter this cannot rule out runs the producer.
    if (filters.length) {
      if (shardArg) return diagramProjects;
      const kit = resolve(repo, "packages/ui-kit");
      const spec = [DIAGRAM_EXPORT_SPEC, relative(kit, resolve(repo, DIAGRAM_EXPORT_SPEC))].map(
        (path) => path.replaceAll("\\", "/").toLowerCase(),
      );
      for (const filter of filters) {
        if (!filter || filter.startsWith("-") || isAbsolute(filter)) return diagramProjects;
        const resolved = relative(kit, resolve(kit, filter)) + (filter.endsWith("/") ? "/" : "");
        const needles = [filter, resolved].map((text) => text.replaceAll("\\", "/").toLowerCase());
        if (spec.some((path) => needles.some((needle) => path.includes(needle))))
          return diagramProjects;
      }
      return [];
    }
    const specs = discoverBrowserSpecsStatic(repo, projects);
    if (!specs || !specs.length) return diagramProjects;
    let selected = specs;
    if (shardArg) {
      const match = /^--shard=([1-9]\d*)\/([1-9]\d*)$/.exec(shardArg);
      if (!match) return diagramProjects;
      const index = Number(match[1]),
        count = Number(match[2]);
      if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index > count)
        return diagramProjects;
      const { balanceBrowserSpecs, readBrowserCosts } = await import("./browser-shards.mjs");
      const costs = readBrowserCosts(resolve(repo, "scripts/browser-shard-costs.json"));
      selected = balanceBrowserSpecs(specs, count, costs)[index - 1] ?? specs;
    }
    return [
      ...new Set(
        selected
          .filter(
            (spec) => diagramProjects.includes(spec.project) && spec.file === DIAGRAM_EXPORT_SPEC,
          )
          .map((spec) => spec.project),
      ),
    ].sort();
  } catch {
    return diagramProjects;
  }
}

/** The complete mounted data is private source + filtered installed packages.
 * Readonly image files and Bun are identified separately. /tmp and /dev/shm
 * are fresh container-owned filesystems, not mounts of host state.
 * Runs one shared Chromium producer container per session attesting every
 * consuming diagram engine in `<session>/shared/producer.json` (#5181).
 * @param {string} repo
 * @param {string[]} projects
 * @returns {string|undefined} */
export function prepareDiagramNativeArtifacts(repo, projects) {
  const engines = [
    ...new Set(
      projects
        .filter((name) => name.startsWith("diagrams-"))
        .map((name) => name.slice("diagrams-".length)),
    ),
  ].sort();
  if (!engines.length) return;
  if (engines.some((name) => !["chromium", "webkit"].includes(name)))
    throw Error("Unsupported native diagram engine");
  const record = JSON.parse(readFileSync(join(repo, "tmp/diagram-export-source.json"), "utf8")),
    runtime = diagramProducerRuntime();
  const session = randomUUID(),
    base = join(repo, "tmp/diagram-export-native-prepared", session);
  mkdirSync(base, { recursive: true });
  const state = mkdtempSync(join(tmpdir(), "odysseus-native-producer-")),
    ownedVolumes = /** @type {string[]} */ ([]),
    ownedContainers = /** @type {string[]} */ ([]);
  let failure,
    failed = false;
  const cleanup = [];
  /** @type {(label:string)=>string} */
  const volume = (label) => {
    const name = `brain-kit-native-${session}-${label}`;
    dockerChecked(["volume", "create", name]);
    ownedVolumes.push(name);
    return name;
  };
  try {
    const runtimeInput = join(state, "runtime");
    mkdirSync(runtimeInput);
    const executable = join(runtimeInput, "bun");
    // Mount exactly the captured bytes identified by runtime.bun, rather than
    // rereading a host pathname after validation. The private file has no writer.
    writeFileSync(executable, runtime.bytes, { mode: 0o755, flag: "wx" });
    const canary = join(state, "ambient-canary");
    writeFileSync(canary, "Odysseus");
    const source = materializeDiagramExportSource(repo, state),
      installed = join(state, "installation"),
      modules = join(installed, "node_modules");
    mkdirSync(modules, { recursive: true });
    // Copy only the resolved external runtime dependency closure for the diagram
    // producer. Hidden package-manager state, unrelated devDependencies, and
    // unrelated workspace aliases never enter the container's filesystem.
    const runtimePackages = diagramRuntimePackages(repo, diagramSourceDomains);
    for (const name of [...runtimePackages].sort()) {
      const destination = join(modules, name);
      mkdirSync(resolve(destination, ".."), { recursive: true });
      cpSync(realpathSync(join(repo, "node_modules", name)), destination, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
      });
    }
    if (
      JSON.stringify(diagramInstallationIdentity(installed)) !== JSON.stringify(record.installation)
    )
      throw Error("NATIVE_EXPORT_PRIVATE_INSTALL_CHANGED");
    const sourceVolume = volume("source"),
      modulesVolume = volume("modules"),
      runtimeVolume = volume("runtime");
    fillPrivateVolume(runtimeInput, runtimeVolume, runtime.image, join(state, "runtime.tar"));
    fillPrivateVolume(source, sourceVolume, runtime.image, join(state, "source.tar"));
    fillPrivateVolume(modules, modulesVolume, runtime.image, join(state, "modules.tar"));
    const destination = join(base, "shared");
    const output = join(state, "output-shared");
    mkdirSync(output);
    const program = `import assert from "node:assert/strict";import {chromium} from "playwright";import {mkdirSync,existsSync} from "node:fs";assert(!existsSync(${JSON.stringify(join(repo, "README.md"))}),"NATIVE_PRODUCER_ORIGINAL_REPO_UNMOUNTED");assert(!existsSync(${JSON.stringify(canary)}),"NATIVE_PRODUCER_HOST_STATE_UNMOUNTED");mkdirSync("/tmp/home",{recursive:true});mkdirSync("/tmp/work");const child=Bun.spawn(["/native-runtime/bun","--preload",${JSON.stringify(join(source, "scripts/test-network-child-preload.ts"))},${JSON.stringify(join(source, "packages/module-diagrams/tests/fixtures/export-artifact-probe.ts"))},"/proof"],{cwd:${JSON.stringify(source)},env:{PATH:"/native-runtime:/usr/local/bin:/usr/bin:/bin",LANG:"C.UTF-8",TZ:"UTC",HOME:"/tmp/home",TMPDIR:"/tmp/work",PUPPETEER_EXECUTABLE_PATH:chromium.executablePath()},stdout:"inherit",stderr:"inherit"});process.exitCode=await child.exited;`;
    const outputVolume = volume("output-shared");
    fillPrivateVolume(output, outputVolume, runtime.image, join(state, "output-shared.tar"));
    const container = `brain-kit-native-${session}-shared`;
    dockerChecked(
      diagramNativeDockerArgs(
        repo,
        source,
        runtime,
        {
          source: sourceVolume,
          modules: modulesVolume,
          output: outputVolume,
          runtime: runtimeVolume,
        },
        container,
        program,
      ),
    );
    ownedContainers.push(container);
    const result = dockerChecked(["start", "--attach", container]);
    const code = Number(
      dockerChecked(["inspect", "--format", "{{.State.ExitCode}}", container]).stdout.trim(),
    );
    if (code !== 0)
      throw Error(`Native diagram producer failed (${code})\n${result.stderr}\n${result.stdout}`);
    dockerChecked(["cp", `${container}:/proof/.`, output]);
    const results = /** @type {{release:{format:string}[],origin:{format:string}[]}} */ (
      JSON.parse(result.stdout)
    );
    if (
      !Array.isArray(results.release) ||
      results.release.map((item) => item.format).join(",") !== "png,pdf" ||
      !Array.isArray(results.origin) ||
      results.origin.map((item) => item.format).join(",") !== "svg,png,pdf"
    )
      throw Error("NATIVE_EXPORT_FIXED_RESULTS");
    const artifacts = results.release,
      origin = results.origin,
      files = Object.fromEntries(
        ["release", "origin"].flatMap((stem) =>
          ["svg", "png", "pdf"].map((format) => {
            const name = `${stem}.${format}`;
            return [name, hash(readFileSync(join(output, name)))];
          }),
        ),
      );
    // Publish only after both actual three-format sequences and all descendants
    // have drained successfully. The browser never manufactures this receipt.
    writeFileSync(
      join(output, "producer.json"),
      JSON.stringify({
        version: 2,
        session,
        producer: "chromium",
        engines,
        checkout: record.checkout,
        source: record.sourceIdentity,
        installation: record.installation.sha256,
        runtime: { image: runtime.image, bun: runtime.bun, sha256: runtime.sha256 },
        artifacts,
        origin,
        files,
      }),
    );
    const staged = mkdtempSync(join(base, "prepared-"));
    cpSync(output, staged, { recursive: true });
    renameSync(staged, destination);
  } catch (error) {
    failure = error;
    failed = true;
  } finally {
    for (const container of ownedContainers) {
      const result = spawnSync("docker", ["rm", "--force", container], { encoding: "utf8" });
      if (result.status !== 0 && !/No such container/.test(result.stderr ?? ""))
        cleanup.push(Error(`Native diagram container cleanup failed: ${container}`));
    }
    for (const name of ownedVolumes) {
      const result = spawnSync("docker", ["volume", "rm", name], { encoding: "utf8" });
      if (result.status !== 0) cleanup.push(Error(`Native diagram volume cleanup failed: ${name}`));
    }
    try {
      rmSync(state, { recursive: true, force: true });
    } catch (error) {
      cleanup.push(error);
    }
  }
  if (cleanup.length)
    throw new AggregateError(
      [...(failed ? [failure] : []), ...cleanup],
      "Native diagram owned-resource cleanup failed",
    );
  if (failed) throw failure;
  return session;
}

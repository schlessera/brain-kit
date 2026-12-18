/** Finite installed bytes actually exposed to the private native export view. */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
/** @typedef {{version:1,packages:number,files:number,bytes:number,sha256:string}} DiagramInstallationIdentity */

/**
 * Platform match for optional native binaries inside the pinned Linux x64 glibc
 * diagram producer image (`mcr.microsoft.com/playwright`). Optional dependencies
 * without platform qualifiers (for example `pdfjs-dist` -> `@napi-rs/canvas`)
 * are omitted so unused native toolkits never inflate the producer volume.
 * @param {{ os?: unknown; cpu?: unknown; libc?: unknown }} manifest
 * @returns {boolean}
 */
function matchesLinuxX64GlibcOptional(manifest) {
  const { os, cpu, libc } = manifest;
  if (!Array.isArray(os) && !Array.isArray(cpu)) return false;
  /** @type {(list: unknown, target: string) => boolean} */
  const matches = (list, target) => {
    if (!Array.isArray(list) || !list.length) return true;
    const entries = list.filter((value) => typeof value === "string");
    if (entries.includes(`!${target}`)) return false;
    const positives = entries.filter((value) => !value.startsWith("!"));
    return positives.length === 0 || positives.includes(target);
  };
  return matches(os, "linux") && matches(cpu, "x64") && matches(libc, "glibc");
}

/**
 * @param {string} directory
 * @returns {{ name?: unknown; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>; optionalDependencies?: Record<string, string>; os?: unknown; cpu?: unknown; libc?: unknown } | null}
 */
function readManifest(directory) {
  const path = join(directory, "package.json");
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Resolve the minimal external top-level `node_modules` package closure needed
 * by the diagram producer (`playwright` + runtime dependencies of every tracked
 * diagram source domain). Workspace `@schlessera/*` packages are excluded here
 * because they are supplied as tracked source inputs instead.
 * @param {string} repo
 * @param {readonly string[]} domains
 * @returns {Set<string>}
 */
export function diagramRuntimePackages(repo, domains) {
  const modulesRoot = join(repo, "node_modules");
  const selected = new Set();
  const visited = new Set();
  /** @type {string[]} */
  const queue = ["playwright"];
  /** @param {string} dep */
  const enqueue = (dep) => {
    if (!dep || dep.startsWith("@schlessera/") || visited.has(dep)) return;
    queue.push(dep);
  };
  for (const domain of domains) {
    const manifest = readManifest(join(repo, "packages", domain));
    if (!manifest) continue;
    for (const dep of Object.keys(manifest.dependencies ?? {})) enqueue(dep);
    for (const dep of Object.keys(manifest.peerDependencies ?? {})) {
      if (!manifest.peerDependenciesMeta?.[dep]?.optional) enqueue(dep);
    }
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) {
      const optional = readManifest(join(modulesRoot, dep));
      if (optional && matchesLinuxX64GlibcOptional(optional)) enqueue(dep);
    }
  }
  /** @param {string} base */
  const scanNestedModules = (base) => {
    const nested = join(base, "node_modules");
    if (!existsSync(nested)) return;
    for (const top of readdirSync(nested).sort()) {
      if (top.startsWith(".")) continue;
      const entries = top.startsWith("@")
        ? readdirSync(join(nested, top))
            .sort()
            .map((child) => join(nested, top, child))
        : [join(nested, top)];
      for (const entry of entries) {
        const nestedManifest = readManifest(entry);
        if (!nestedManifest) continue;
        for (const dep of Object.keys(nestedManifest.dependencies ?? {})) enqueue(dep);
        for (const dep of Object.keys(nestedManifest.peerDependencies ?? {})) {
          if (!nestedManifest.peerDependenciesMeta?.[dep]?.optional) enqueue(dep);
        }
        for (const dep of Object.keys(nestedManifest.optionalDependencies ?? {})) {
          const optional = readManifest(join(modulesRoot, dep));
          if (optional && matchesLinuxX64GlibcOptional(optional)) enqueue(dep);
        }
        scanNestedModules(entry);
      }
    }
  };
  while (queue.length) {
    const name = /** @type {string} */ (queue.shift());
    if (!name || name.startsWith("@schlessera/") || visited.has(name)) continue;
    visited.add(name);
    const directory = join(modulesRoot, name);
    const manifest = readManifest(directory);
    if (!manifest) continue;
    selected.add(name);
    for (const dep of Object.keys(manifest.dependencies ?? {})) enqueue(dep);
    for (const dep of Object.keys(manifest.peerDependencies ?? {})) {
      if (!manifest.peerDependenciesMeta?.[dep]?.optional) enqueue(dep);
    }
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) {
      const optional = readManifest(join(modulesRoot, dep));
      if (optional && matchesLinuxX64GlibcOptional(optional)) enqueue(dep);
    }
    scanNestedModules(directory);
  }
  return selected;
}

/** Top-level aliases select packages; internal relative file links are bounded.
 * Escaping/directory aliases and special files stay unsupported.
 * @param {string} repo
 * @param {ReadonlySet<string>} [allowlist]
 * @returns {DiagramInstallationIdentity} */
export function diagramInstallationIdentity(repo, allowlist) {
  const hash = createHash("sha256");
  let files = 0,
    bytes = 0,
    packages = 0,
    installationRoot;
  /** @type {(base:string,path:string)=>void} */
  const walk = (base, path) => {
    const absolute = path ? join(base, path) : base,
      stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(absolute),
        real = realpathSync(absolute);
      if (isAbsolute(target) || !real.startsWith(base + "/") || !lstatSync(real).isFile())
        throw Error("Unsupported native dependency alias");
      hash.update(JSON.stringify([path, "link", target, relative(base, real)]) + "\n");
      return;
    }
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([path, "directory", stat.mode & 0o777]) + "\n");
      for (const name of readdirSync(absolute).sort()) walk(base, path ? `${path}/${name}` : name);
    } else if (stat.isFile()) {
      if (++files > 250000 || (bytes += stat.size) > 8 * 1024 ** 3)
        throw Error("Unbounded native dependency inventory");
      hash.update(
        JSON.stringify([
          path,
          "file",
          stat.mode & 0o777,
          createHash("sha256").update(readFileSync(absolute)).digest("hex"),
        ]) + "\n",
      );
    } else throw Error("Unsupported native dependency entry");
  };
  // One order for both callers: the allowlist and the directory listing are
  // sorted by full package name, so `@aws-sdk/b` precedes `@aws/a` in each.
  const packageNames = allowlist
    ? [...allowlist].sort()
    : readdirSync(join(repo, "node_modules"))
        .flatMap((top) => {
          if (top.startsWith(".")) return [];
          return top.startsWith("@")
            ? readdirSync(join(repo, "node_modules", top)).map((child) => `${top}/${child}`)
            : [top];
        })
        .sort();
  for (const name of packageNames) {
    if (name.startsWith("@schlessera/")) continue;
    if (++packages > 10000) throw Error("Unbounded native dependency packages");
    const base = realpathSync(join(repo, "node_modules", name));
    if (!base.endsWith("/" + name)) throw Error("NATIVE_DEPENDENCY_ORIGIN_CHANGED");
    const origin = base.slice(0, -name.length - 1);
    if (installationRoot !== undefined && installationRoot !== origin)
      throw Error("NATIVE_DEPENDENCY_ORIGIN_CHANGED");
    installationRoot = origin;
    const manifest = JSON.parse(readFileSync(join(base, "package.json"), "utf8"));
    if (typeof manifest.name !== "string" || !manifest.name || typeof manifest.version !== "string")
      throw Error("Unsupported native dependency identity");
    hash.update(JSON.stringify([name, manifest.name, manifest.version]) + "\n");
    walk(base, "");
  }
  return { version: 1, packages, files, bytes, sha256: hash.digest("hex") };
}

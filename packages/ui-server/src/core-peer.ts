/** One lazy resolution boundary for every supported operation of the optional core peer. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, sep } from "node:path";

export const CORE_PACKAGE = "@schlessera/brain";

// See docs/decisions/host-core-peer.md for tag and workspace evidence. A
// range alone never authorizes a call. The entry and its functions must exist.
const features = {
  queries: ["queries", ">=0.40.0 <1.0.0"],
  scratch: ["module", ">=0.42.0 <1.0.0"],
  references: ["queries", ">=0.44.0 <1.0.0"],
  storage: ["storage", ">=0.44.0 <1.0.0"],
  host: ["host", ">=0.46.0 <1.0.0"],
} as const;
type Feature = keyof typeof features;
export const coreRange = (feature: Feature): string => features[feature][1];

export type CoreRefusal =
  | "not_installed"
  | "identity_mismatch"
  | "version_unsupported"
  | "operation_missing"
  | "load_failed";

export interface CoreModuleLoader {
  resolve(specifier: string): string;
  load(specifier: string, resolved: string): unknown;
}

function defaultLoader(): CoreModuleLoader {
  const require = createRequire(import.meta.url);
  return {
    resolve: (specifier) => realpathSync(require.resolve(specifier)),
    // `require` keeps a manifest for the life of the process, which would hide an upgrade in place.
    load: (specifier, resolved) =>
      specifier.endsWith("/package.json")
        ? JSON.parse(readFileSync(resolved, "utf8"))
        : require(resolved),
  };
}

// Internal test hook. The package does not export it.
let loaderOverride: (() => CoreModuleLoader) | null = null;
export function setCoreModuleLoaderForTesting(factory: (() => CoreModuleLoader) | null): void {
  loaderOverride = factory;
}

/** Strictly below the package directory. */
export function inside(dir: string, file: string): boolean {
  return isWithin(dir, file, {
    includeRoot: false,
    resolvePaths: true,
    separator: sep,
    trailingSeparator: "boundary",
  });
}

export type Resolved =
  | { ok: true; entry: Record<string, unknown>; version: string }
  | Refusal;

interface Manifest {
  name?: unknown;
  version?: unknown;
}

/** The version, or "" when it is not one. It reaches logs and status, so nothing else may pass. */
function manifestVersion(manifest: Manifest): string {
  const { version } = manifest;
  return typeof version === "string" && /^\d{1,9}(\.\d{1,9}){2}([-+][\w.+-]{1,64})?$/.test(version)
    ? version
    : "";
}

type Refusal = { ok: false; reason: CoreRefusal; version?: string };

/** The required entry and range, the failed check and the installed version. No paths or native text. */
export function coreRefusalText(
  feature: Feature,
  { reason, version }: Omit<Refusal, "ok">,
): string {
  const found = !version
    ? ""
    : reason === "not_installed"
      ? `: ${version} does not provide this entry`
      : `: ${version} is installed`;
  return `${CORE_PACKAGE}/${features[feature][0]} ${coreRange(feature)} unavailable (${reason}${found})`;
}

/** Its message is {@link coreRefusalText}, safe to show an operator. */
class CoreUnavailableError extends Error {}

/** What to tell an operator when loading `feature` failed. Any other error keeps its text private. */
export function coreFailureText(feature: Feature, error: unknown): string {
  return error instanceof CoreUnavailableError
    ? error.message
    : coreRefusalText(feature, { reason: "load_failed" });
}

/** For storage, exclude redirects into the brain even before reading the manifest. */
export function resolveCore(feature: Feature, brainPath?: string): Resolved {
  const loader = (loaderOverride ?? defaultLoader)();
  const manifestName = `${CORE_PACKAGE}/package.json`;
  const [entry, range] = features[feature];
  const specifier = `${CORE_PACKAGE}/${entry}`;
  let manifestPath: string;
  let entryPath: string;
  try {
    manifestPath = loader.resolve(manifestName);
  } catch {
    return { ok: false, reason: "not_installed" };
  }
  try {
    entryPath = loader.resolve(specifier);
  } catch {
    // Name the release that lacks the entry. Never read a manifest inside content.
    let version = "";
    try {
      if (brainPath === undefined || !inside(realpathSync(brainPath), manifestPath)) {
        const manifest = loader.load(manifestName, manifestPath) as Manifest;
        if (manifest?.name === CORE_PACKAGE) version = manifestVersion(manifest);
      }
    } catch {
      // The entry is missing either way.
    }
    return { ok: false, reason: "not_installed", ...(version ? { version } : {}) };
  }
  if (!inside(dirname(manifestPath), entryPath)) return { ok: false, reason: "identity_mismatch" };
  let manifest: Manifest;
  try {
    if (brainPath !== undefined) {
      const root = realpathSync(brainPath);
      if (inside(root, manifestPath) || inside(root, entryPath))
        return { ok: false, reason: "identity_mismatch" };
    }
    manifest = loader.load(manifestName, manifestPath) as Manifest;
  } catch {
    return { ok: false, reason: "load_failed" };
  }
  if (!manifest || manifest.name !== CORE_PACKAGE)
    return { ok: false, reason: "identity_mismatch" };
  const version = manifestVersion(manifest);
  if (!version || !Bun.semver.satisfies(version, range))
    return { ok: false, reason: "version_unsupported", ...(version ? { version } : {}) };
  try {
    const loaded = loader.load(specifier, entryPath);
    if (loaded && typeof loaded === "object")
      return { ok: true, entry: loaded as Record<string, unknown>, version };
  } catch {
    // Never return native errors or installation paths to a client.
  }
  return { ok: false, reason: "load_failed", version };
}

/** Return only verified functions, even when the entry exports other operations. */
export function operations<T>(
  resolved: Resolved,
  names: readonly (keyof T & string)[],
): { ok: true; value: T } | Refusal {
  if (!resolved.ok) return resolved;
  const selected: Record<string, unknown> = {};
  for (const name of names) {
    const fn = resolved.entry[name];
    if (typeof fn !== "function")
      return { ok: false, reason: "operation_missing", version: resolved.version };
    selected[name] = fn;
  }
  return { ok: true, value: selected as T };
}

/** Required by this operation only. Other features can still use their own entries. */
export function requireCore<T>(
  feature: Feature,
  names: readonly (keyof T & string)[],
  brainPath?: string,
): T {
  const result = operations<T>(resolveCore(feature, brainPath), names);
  if (!result.ok) throw new CoreUnavailableError(coreRefusalText(feature, result));
  return result.value;
}

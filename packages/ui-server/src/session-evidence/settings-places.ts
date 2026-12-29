import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  WORKER_DATA_ROOT,
  WORKER_SCRATCH,
  WORKER_STATE,
  WORKER_XDG_DIRS,
} from "@schlessera/brain-host-runtime/internal";
import { resolveWebSearchConfigPath } from "@schlessera/brain-ui-sdk/internal";
import { GOOGLE_DEFAULT_DIRS } from "../google/home.js";

/** Where this host, its runtimes and their workers keep settings and logins (exclusion rule 2). */
export interface SettingsPlaces {
  /** Known by any path that could end at the file. */
  readonly files?: readonly string[];
  /** Everything in them counts. */
  readonly directories?: readonly string[];
  /** What a relative path starts from: the brain, where every turn runs. */
  readonly root?: string;
  /** What `~` can stand for: the server's home, and a worker's own. */
  readonly homes?: readonly string[];
}

/** pi's runtime state in a worker: `PI_WORKER_STATE`, which this package cannot import. */
export const PI_WORKER_SETTINGS = join(WORKER_SCRATCH, "pi-state");
/** Settings an administrator lays down for every Claude process of the machine. */
const CLAUDE_MANAGED_SETTINGS = "/etc/claude-code";
/** The brain's folder of module settings, which override `brain.config.*` (`moduleSettingsPath`). */
const MODULE_SETTINGS = "settings";

/** The path itself and, where it is reached through a link, what it leads to. */
function spellings(path: string): string[] {
  let existing = path,
    rest = "";
  for (;;) {
    try {
      return [...new Set([path, join(realpathSync(existing), rest)])];
    } catch {
      // A file or directory that is not there yet still has an existing parent.
      if (dirname(existing) === existing) return [path];
      rest = join(basename(existing), rest);
      existing = dirname(existing);
    }
  }
}

interface SettingsPlacesInput {
  readonly brainPath: string;
  /** The variables that move a runtime's settings, as `resolveRuntimeSettingsEnv` reads them. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Files the server's own configuration names. */
  readonly files: readonly (string | undefined)[];
  /** Homes of host credentials, and state that holds a copy of the settings. */
  readonly directories: readonly (string | undefined)[];
}

/**
 * The one list of settings locations an export withholds. Each place a
 * variable can move is listed beside its default, which stays in use by
 * whatever does not read that variable.
 */
export function settingsPlaces(input: SettingsPlacesInput): Required<SettingsPlaces> {
  const { env } = input,
    home = env.HOME || "/root";
  const located = (paths: readonly (string | undefined)[]) => [
    ...new Set(
      paths
        .filter((path) => path !== undefined && path !== "")
        // pi reads a leading `~` in its variable; the other readers take the value as it is.
        .flatMap((path) => [
          resolve(path!),
          ...(/^~(?:\/|$)/.test(path!) ? [join(home, path!.slice(1))] : []),
        ])
        .flatMap(spellings),
    ),
  ];
  const xdg = env.XDG_CONFIG_HOME;
  return {
    files: located([...input.files, resolveWebSearchConfigPath(env)]),
    directories: located([
      env.CLAUDE_CONFIG_DIR,
      join(home, ".claude"),
      CLAUDE_MANAGED_SETTINGS,
      env.PI_CODING_AGENT_DIR,
      join(home, ".pi"),
      xdg && join(xdg, "pi"),
      ...GOOGLE_DEFAULT_DIRS.map((directory) => join(home, directory)),
      ...input.directories,
      join(input.brainPath, MODULE_SETTINGS),
      // A worker's copies, at the paths its tools see them.
      join(WORKER_DATA_ROOT, MODULE_SETTINGS),
      WORKER_STATE,
      PI_WORKER_SETTINGS,
      WORKER_XDG_DIRS.XDG_CONFIG_HOME,
    ]),
    root: resolve(input.brainPath),
    homes: [...(isAbsolute(home) ? [home] : []), WORKER_SCRATCH],
  };
}

/**
 * Environment chokepoint — the ONLY file in this package allowed to touch
 * `process.env` (enforced by `scripts/checks/check-env-access.ts`).
 *
 * `ENV_VARS` lists the variables read by a fixed name; `DYNAMIC_ENV_READS`
 * documents the families whose names are data. Those go through
 * `readEnvVar()` at call time — never cache the result at module scope. Both
 * are the runtime-introspectable contract the env parity gate diffs against
 * the package's env documentation.
 */

import { readFileSync, statSync, type BigIntStats } from "fs";

// The descriptor contract and readEnvVar are shared across every chokepoint
// via @schlessera/brain-common/internal/env.
import type { DynamicEnvReadSpec } from "@schlessera/brain-common/internal/env";
export type { DynamicEnvReadSpec } from "@schlessera/brain-common/internal/env";
export { readEnvVar } from "@schlessera/brain-common/internal/env";
import {
  REVERSE_GEOCODE_ENV_VARS,
  resolveReverseGeocodeConfig,
  type ExecWrapperConfig,
  type ReverseGeocodeConfig,
} from "@schlessera/brain-ui-sdk/server";
import {
  readWebSearchOverride,
  readWebSearchRouting,
  resolveWebSearchConfigPath,
  webSearchProvider,
  WEB_SEARCH_ENV_NAMES,
} from "../web-search.js";
import {
  EXEC_KILLER_ENV,
  EXEC_WRAPPER_ENV,
  validateExecWrapper,
} from "@schlessera/brain-ui-sdk/server";
import { filterSubprocessEnv, parseSubprocessEnvExtra } from "@schlessera/brain-ui-sdk/server";

/**
 * One environment variable this package reads.
 *
 * Deliberately LOCAL and narrower than the shared EnvVarSpec: this is the
 * package's published descriptor shape, and widening it to the shared
 * union would be a breaking change for typed consumers of ENV_VARS.
 */
export interface EnvVarSpec {
  /** Variable name as it appears in the environment. */
  name: string;
  /** What it controls. */
  description: string;
  /** Behaviour when the variable is unset, when there is a default. */
  default?: string;
  required: boolean;
}

export const ENV_VARS: readonly EnvVarSpec[] = [
  {
    name: EXEC_WRAPPER_ENV,
    description:
      "Absolute path to an executable every tool subprocess is launched " +
      "through, as `<wrapper> <program> <args…>`. Lets a host run the agent's " +
      "children as another user without this package knowing how. It is an " +
      "argv[0], never a command line: no shell parses it. Unset, spawns are " +
      "exactly what they were.",
    default: "(none — spawn the program directly)",
    required: false,
  },
  {
    name: EXEC_KILLER_ENV,
    description:
      "Absolute path to an authorised helper that cancels a wrapped process " +
      "group, invoked as `<killer> <pgid> <TERM|KILL|INT>`. Needed only when " +
      "the wrapper changes uid: signalling then fails with EPERM however the " +
      "group is arranged, and an aborted turn would keep running.",
    default: "(none — signal the group directly)",
    required: false,
  },
  {
    name: "BRAIN_UI_SUBPROCESS_ENV_EXTRA",
    description:
      "Comma-separated environment variable names to admit to pi tool " +
      "subprocesses when an operator integration needs a variable outside " +
      "the shipped agent allowlist. Names are trimmed; malformed entries are " +
      "ignored; the control variable itself is never forwarded.",
    default: "(empty)",
    required: false,
  },
  {
    name: "BRAIN_UI_PI_CREDENTIAL_ORIGINS",
    description:
      "Exact origins (scheme, host and port) each pi provider's credential " +
      "may reach through a governed turn's inference relay, besides the " +
      "origins of that provider's built-in models: " +
      "`provider=origin[,origin];provider=origin`. Required when pi's " +
      "models.json points a provider at another origin on a host with " +
      "managed native storage; otherwise that turn is refused before its " +
      "credential is read. A malformed entry refuses every relayed pi turn.",
    required: false,
  },
  {
    name: "PI_CODING_AGENT_DIR",
    description:
      "pi's own state directory: its login, models and settings. Inside an " +
      "agent worker the server sets it to that worker's private copy.",
    default: "~/.pi/agent",
    required: false,
  },
  ...REVERSE_GEOCODE_ENV_VARS,
];

/** Statically-named environment configuration, resolved at call time. */
export interface PiBackendEnv {
  /** BRAIN_UI_REVERSE_GEOCODE is not falsy (0/false/off/no, case-insensitive). */
  reverseGeocodeEnabled: boolean;
  /** NOMINATIM_URL with the public-OSM default applied. */
  nominatimUrl: string;
  /** NOMINATIM_USER_AGENT with the default applied. */
  nominatimUserAgent: string;
  /** NOMINATIM_PUBLIC_SERVICE_ELIGIBLE explicitly records informed eligibility. */
  nominatimPublicServiceEligible: boolean;
}

/** Resolve the statically-named variables. Reads happen here and only here. */
export function resolveEnv(env: NodeJS.ProcessEnv = process.env): PiBackendEnv {
  const geocoding = resolveReverseGeocodeConfig(env);
  return {
    reverseGeocodeEnabled: geocoding.enabled,
    nominatimUrl: geocoding.url,
    nominatimUserAgent: geocoding.userAgent,
    nominatimPublicServiceEligible: geocoding.publicServiceEligible ?? false,
  };
}

/** The location tool's geocoding service, read at call time. */
export function reverseGeocodeConfig(): ReverseGeocodeConfig {
  return resolveReverseGeocodeConfig(process.env);
}

/**
 * Resolve explicitly supplied environment at a compatibility edge. Host exec
 * configuration takes precedence, including an explicitly empty object.
 */
function resolveExecConfig(env: NodeJS.ProcessEnv): ExecWrapperConfig {
  return {
    wrapper: validateExecWrapper(env[EXEC_WRAPPER_ENV]),
    killer: validateExecWrapper(env[EXEC_KILLER_ENV]),
  };
}

export const DYNAMIC_ENV_READS: readonly DynamicEnvReadSpec[] = [
  {
    source: "web-search provider catalog (`WEB_SEARCH_PROVIDERS`)",
    description:
      "Presence check for each web-search provider's API key (EXA_API_KEY, " +
      "PERPLEXITY_API_KEY, BRAVE_API_KEY, …), so a provider configured by " +
      "environment rather than by `web-search.json` is not reported as " +
      "unusable. Values are never read out.",
  },
  {
    source: "pi provider API key for a restricted autonomous turn",
    description:
      "The selected provider's key from pi's own environment variable, or a " +
      "`$NAME` reference in `auth.json` or `models.json`, read in the server " +
      "for the inference relay. The worker never receives the value.",
  },
  {
    source: "pi provider API key for a trusted local turn the relay does not carry",
    description:
      "In local mode with a trusted repository, the selected provider's own key " +
      "variables, or the names its login references, are given to that one worker " +
      "when the inference relay cannot carry the profile. No other provider's are.",
  },
  {
    source: "filtered environment snapshot (`subprocessEnv`)",
    description:
      "At each tool or brain command spawn, forwards the SDK agent allowlist plus valid operator " +
      "names from BRAIN_UI_SUBPROCESS_ENV_EXTRA and explicitly admitted per-spawn " +
      "names. The control variable itself is never forwarded. This is internal " +
      "transport, not unrestricted inheritance or additional supported configuration.",
  },
];

/**
 * The environment the web-search surface reads: the variables that locate the
 * extension's `web-search.json`, plus each provider's API-key variable.
 *
 * PRESENCE is all anything does with the key values — they are never logged,
 * returned over the API, or copied into the config file. Reading them here
 * keeps the rest of the package taking configuration as a value.
 */
export function resolveWebSearchEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  return Object.fromEntries(WEB_SEARCH_ENV_NAMES.map((name) => [name, env[name]]));
}

let enabledWebSearchNamesCache:
  | {
      path: string;
      mtimeNs: bigint;
      ctimeNs: bigint;
      size: bigint;
      ino: bigint;
      names: readonly string[];
    }
  | undefined;

/**
 * Environment names for the providers selected by the active web-search
 * config. A malformed or absent file has no explicit enabled set.
 * Cached by file path and stat identity so repeated `grep`/`bash` tool calls
 * do not re-read and re-parse an unchanged `web-search.json` (#6081).
 */
export function resolveEnabledWebSearchEnvNames(): string[] {
  try {
    const path = resolveWebSearchConfigPath(process.env);
    let stat: BigIntStats;
    try {
      stat = statSync(path, { bigint: true });
    } catch {
      return [];
    }
    if (
      enabledWebSearchNamesCache &&
      enabledWebSearchNamesCache.path === path &&
      enabledWebSearchNamesCache.mtimeNs === stat.mtimeNs &&
      enabledWebSearchNamesCache.ctimeNs === stat.ctimeNs &&
      enabledWebSearchNamesCache.size === stat.size &&
      enabledWebSearchNamesCache.ino === stat.ino
    ) {
      return [...enabledWebSearchNamesCache.names];
    }
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    let names: string[];
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      names = [];
    } else {
      const config = parsed as Record<string, unknown>;
      const override = readWebSearchOverride(config);
      const ids = override
        ? override.split(",").map((id) => id.trim())
        : readWebSearchRouting(config);
      names = [
        ...new Set(
          ids
            .map((id) => webSearchProvider(id)?.envVar)
            .filter((name): name is string => Boolean(name)),
        ),
      ];
    }
    enabledWebSearchNamesCache = {
      path,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      size: stat.size,
      ino: stat.ino,
      names,
    };
    return [...names];
  } catch {
    return [];
  }
}

/** Names an operator explicitly admits to tool subprocesses (BRAIN_UI_SUBPROCESS_ENV_EXTRA). */
export function operatorAdmittedEnvNames(): string[] {
  return parseSubprocessEnvExtra(process.env.BRAIN_UI_SUBPROCESS_ENV_EXTRA);
}

/** Allowlisted ambient environment handed to each pi tool subprocess. */
export function subprocessEnv(extraNames: readonly string[] = []): NodeJS.ProcessEnv {
  const operatorNames = parseSubprocessEnvExtra(process.env.BRAIN_UI_SUBPROCESS_ENV_EXTRA);
  return filterSubprocessEnv(process.env, "agent", [...operatorNames, ...extraNames]);
}

/** Inside a worker: where its launcher placed pi's private state. Unset without a launcher. */
export function workerAgentDir(): string | undefined {
  return process.env.PI_CODING_AGENT_DIR;
}

/** Legacy hosts omitting exec retain the ambient wrapper at their compatibility edge. */
export function ambientExecConfig(): ExecWrapperConfig {
  return resolveExecConfig(process.env);
}

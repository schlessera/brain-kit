/**
 * Web-search configuration, as a host edits it.
 *
 * The host owns the HTTP surface and the file; this backend owns what the
 * file means. Every function is pure over a parsed `web-search.json`, so the
 * host reads and writes it, and a host without this package has none of it.
 */

import type { WebSearchBrief } from "@schlessera/brain-ui-sdk/server";
import {
  WEB_SEARCH_ENV_NAMES,
  WEB_SEARCH_FALLBACK_ON,
  WEB_SEARCH_PROVIDER_KEYS,
  WEB_SEARCH_PROVIDERS,
  hasWebSearchCredential,
  readWebSearchOverride,
  readWebSearchRouting,
  resolveWebSearchConfigPath,
  webSearchBrief,
  webSearchKeySource,
  webSearchProvider,
  type WebSearchProviderSpec,
} from "./web-search.js";

type JsonRecord = Record<string, unknown>;
type EnvRecord = Readonly<Record<string, string | undefined>>;

/**
 * One provider a host can switch on. Says whether a key exists and where it
 * comes from, never what it is.
 *
 * @experimental
 */
export interface WebSearchProviderStatus {
  id: string;
  label: string;
  /** In the active chain. */
  enabled: boolean;
  /** Whether this provider accepts an API key. */
  hasKeyField: boolean;
  /** A key for it is stored in the config file. */
  keyConfigured: boolean;
  /** Its key comes from the environment instead: not editable in the file. */
  keyFromEnv: boolean;
  /** The stored key is a credential command (`!command`), which is never run. */
  keyIsCommand: boolean;
  /** Works without any credential. */
  keyless: boolean;
  /** Qualitative cost. */
  costNote: string;
  /** What it is good at. */
  blurb: string;
}

/** @experimental */
export interface WebSearchStatus {
  /** The active chain, in the order it is tried. Empty: the extension picks. */
  order: string[];
  /** A single-provider selection in the file, which overrides the chain. */
  overriddenBy: string | null;
  providers: WebSearchProviderStatus[];
}

/**
 * A requested change, as received: each field is checked before it applies.
 *
 * @experimental
 */
export interface WebSearchChange {
  /** Provider id to on or off. */
  enabled?: unknown;
  /** Provider id to a new key, or null or "" to remove it. */
  apiKeys?: unknown;
  /** True drops a single-provider selection. */
  clearOverride?: unknown;
}

/** @experimental */
export type WebSearchUpdate = { ok: true; config: JsonRecord } | { ok: false; error: string };

/**
 * What a host needs to show and edit this backend's web-search configuration.
 * Load it with the backend package, which a host may not have installed.
 *
 * @experimental
 */
export interface WebSearchSettings {
  /** The environment variables the functions below read from `env`. */
  readonly envNames: readonly string[];
  /** Where the config file is. A change applies to conversations started after it. */
  configPath(env: EnvRecord): string;
  status(config: JsonRecord, env: EnvRecord): WebSearchStatus;
  /** The config with `change` applied and every key it does not manage kept. Never changes `config`. */
  update(config: JsonRecord, change: WebSearchChange, env: EnvRecord): WebSearchUpdate;
  /** The providers a search can reach, in the order they are tried. */
  brief(config: JsonRecord, options: { toolName: string; env: EnvRecord }): WebSearchBrief;
}

/** Cheapest first: a chain, so a paid provider is reached only when the free ones fail. */
function orderByCost(ids: Iterable<string>): string[] {
  return [...new Set(ids)]
    .map((id) => webSearchProvider(id))
    .filter((spec): spec is WebSearchProviderSpec => Boolean(spec))
    .sort((a, b) => a.costRank - b.costRank)
    .map((spec) => spec.id);
}

function status(config: JsonRecord, env: EnvRecord): WebSearchStatus {
  const order = orderByCost(readWebSearchRouting(config));
  const enabled = new Set(order);
  return {
    order,
    overriddenBy: readWebSearchOverride(config),
    providers: WEB_SEARCH_PROVIDERS.map((p) => {
      const stored = p.keyField === null ? undefined : config[p.keyField];
      return {
        id: p.id,
        label: p.label,
        enabled: enabled.has(p.id),
        hasKeyField: p.keyField !== null,
        keyConfigured: typeof stored === "string" && stored.trim() !== "",
        keyFromEnv: Boolean(p.envVar && (env[p.envVar] ?? "").trim() !== ""),
        keyIsCommand: webSearchKeySource(stored, env) === "command",
        keyless: p.keyless,
        costNote: p.costNote,
        blurb: p.blurb,
      };
    }),
  };
}

const isRecord = (value: unknown): value is JsonRecord =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const refuse = (error: string): WebSearchUpdate => ({ ok: false, error });

function update(current: JsonRecord, change: WebSearchChange, env: EnvRecord): WebSearchUpdate {
  const config = { ...current };

  // Keys first: enabling a provider in the same change as its key must see
  // that key when the credential check runs.
  if (change.apiKeys !== undefined) {
    if (!isRecord(change.apiKeys)) return refuse("apiKeys must be an object.");
    for (const [id, value] of Object.entries(change.apiKeys)) {
      const spec = webSearchProvider(id);
      if (!spec || spec.keyField === null)
        return refuse(`Provider "${id}" does not take an API key here.`);
      if (value === null || value === "") {
        delete config[spec.keyField];
        continue;
      }
      const key = typeof value === "string" ? value.trim() : "";
      if (!key || key.length > 512 || /[\r\n]/.test(key))
        return refuse(`Invalid API key for "${id}".`);
      config[spec.keyField] = key;
    }
  }

  if (change.enabled !== undefined) {
    if (!isRecord(change.enabled)) return refuse("enabled must be an object.");
    // A pre-toggle single-provider config is the starting set, so the first
    // save after an upgrade keeps what the deployment was using.
    const routed = readWebSearchRouting(config);
    const override = readWebSearchOverride(config);
    const chain = new Set(
      routed.length > 0 || !override
        ? routed
        : override
            .split(",")
            .map((id) => id.trim())
            .filter((id) => webSearchProvider(id)),
    );
    for (const [id, value] of Object.entries(change.enabled)) {
      const spec = webSearchProvider(id);
      if (!spec) return refuse(`Unknown provider "${id}".`);
      if (typeof value !== "boolean") return refuse(`enabled.${id} must be a boolean.`);
      if (!value) {
        chain.delete(id);
        continue;
      }
      // The extension skips a provider with no credential, leaving a chain
      // entry that silently never runs. Refuse instead.
      if (!hasWebSearchCredential(spec, config, env))
        return refuse(`${spec.label} needs an API key before it can be enabled.`);
      chain.add(id);
    }
    const providers = orderByCost(chain);
    if (providers.length === 0) {
      // Nothing enabled: hand the choice back to the extension's own auto
      // chain rather than writing an empty (invalid) routing block.
      delete config.searchRouting;
    } else {
      config.searchRouting = {
        ...(isRecord(config.searchRouting) ? config.searchRouting : {}),
        providers,
        fallbackOn: [...WEB_SEARCH_FALLBACK_ON],
      };
    }
  }

  // Any single-provider key overrides searchRouting outright, so owning the
  // chain means removing them, including the one pi's own /curator command
  // writes back.
  if (change.enabled !== undefined || change.clearOverride === true)
    for (const key of WEB_SEARCH_PROVIDER_KEYS) delete config[key];

  return { ok: true, config };
}

/** @experimental */
export const webSearchSettings: WebSearchSettings = Object.freeze({
  envNames: WEB_SEARCH_ENV_NAMES,
  configPath: resolveWebSearchConfigPath,
  status,
  update,
  brief: webSearchBrief,
});

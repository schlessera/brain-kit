/**
 * pi's web-search configuration (`webSearchSettings`), loaded only when a
 * request or a boot with pi configured needs it. The pi package is optional,
 * so its types are mirrored here instead of imported; the real package is
 * checked against them in `tests/web-search-routes.test.ts`.
 */

import { loadBackendModule, MissingBackendError } from "./backend.js";

type JsonRecord = Record<string, unknown>;
type EnvRecord = Readonly<Record<string, string | undefined>>;

/** One toggleable provider, as the Settings UI renders it. */
interface WebSearchProviderView {
  id: string;
  label: string;
  enabled: boolean;
  hasKeyField: boolean;
  keyConfigured: boolean;
  keyFromEnv: boolean;
  /** A stored `!command` key: the host web executor never runs one (#3686). */
  keyIsCommand: boolean;
  keyless: boolean;
  costNote: string;
  blurb: string;
}

/** What the config file says, in the shape `GET /api/web-search` answers with. */
export interface WebSearchStatusView {
  order: string[];
  overriddenBy: string | null;
  providers: WebSearchProviderView[];
}

/** Structural mirror of the pi package's `WebSearchSettings`. */
export interface WebSearchSettingsMirror {
  readonly envNames: readonly string[];
  configPath(env: EnvRecord): string;
  status(config: JsonRecord, env: EnvRecord): WebSearchStatusView;
  update(
    config: JsonRecord,
    change: { enabled?: unknown; apiKeys?: unknown; clearOverride?: unknown },
    env: EnvRecord,
  ): { ok: true; config: JsonRecord } | { ok: false; error: string };
  brief(
    config: JsonRecord,
    options: { toolName: string; env: EnvRecord },
  ): { providers: Array<{ id: string }> };
}

/** Pi is configured, but no package here can say what its web-search configuration means. */
export class WebSearchSettingsUnavailable extends Error {}

export async function loadWebSearchSettings(
  importer?: (specifier: string) => Promise<unknown>,
): Promise<WebSearchSettingsMirror> {
  let found: Partial<WebSearchSettingsMirror> | undefined;
  try {
    ({ webSearchSettings: found } = (await loadBackendModule("pi", importer)) as {
      webSearchSettings?: Partial<WebSearchSettingsMirror>;
    });
  } catch (error) {
    if (!(error instanceof MissingBackendError)) throw error;
    throw new WebSearchSettingsUnavailable(
      'The pi backend is configured, but "@schlessera/brain-backend-pi" is not installed.',
    );
  }
  if (
    !found ||
    !Array.isArray(found.envNames) ||
    (["configPath", "status", "update", "brief"] as const).some(
      (name) => typeof found[name] !== "function",
    )
  )
    throw new WebSearchSettingsUnavailable(
      'The installed "@schlessera/brain-backend-pi" does not export the webSearchSettings this ' +
        "server needs. Install the version that matches the server.",
    );
  return found as WebSearchSettingsMirror;
}

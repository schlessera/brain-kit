/**
 * Web-search configuration for the pi backend's `pi-web-access` extension —
 * the Settings UI's way to enable providers and store their API keys without
 * a shell on the host.
 *
 * Providers are TOGGLES, not a single choice, and the enabled set is written
 * as a chain, cheapest first. What the file means (the provider catalog, the
 * chain, the single-provider selection that overrides it, which keys count)
 * is the pi package's `webSearchSettings`; this surface owns the HTTP
 * contract and the file.
 *
 * Each conversation's web tools read the file when their executor starts, so
 * a change here reaches the next conversation without a restart.
 *
 * Key VALUES never leave the server: GET reports only which providers have a
 * key configured. Mount BEHIND the /api auth guard.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { Hono } from "hono";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";
import { WEB_TOOL_UNAVAILABLE_FEATURES } from "@schlessera/brain-ui-sdk/internal";
import type { WebToolUnavailableFeature } from "@schlessera/brain-ui-sdk/internal";
import type { AgentConfig } from "../config/env.js";
import { resolveWebSearchEnv } from "../config/env.js";
import { loadBackendDescriptor } from "../agent/backend.js";
import {
  loadWebSearchSettings,
  WebSearchSettingsUnavailable,
  type WebSearchSettingsMirror,
  type WebSearchStatusView,
} from "../agent/web-search-settings.js";

interface WebSearchConfigView extends WebSearchStatusView {
  /** False when the pi backend is not configured — the client hides the card. */
  configured: boolean;
  /**
   * Labels of the models these providers actually reach — the pi profiles.
   * Claude models use the Agent SDK's own Anthropic-hosted WebSearch, which
   * has no provider setting, so the card has to say who it is talking about.
   */
  appliesTo: string[];
  /** What the host web tools do not offer, whatever the config says (#3686). */
  unavailable: readonly WebToolUnavailableFeature[];
}

interface WebSearchRoutesDeps {
  agent: AgentConfig;
  /** True while boot excluded pi as unavailable (#3817): the routes answer as if pi were not configured. */
  excluded?: () => boolean;
  /** Test seam — overrides the config file location. */
  configPath?: string;
  /** Test seam — overrides the environment credential lookup. */
  env?: Record<string, string | undefined>;
  /** Test seam — forwarded to loadBackendModule. */
  importer?: (specifier: string) => Promise<unknown>;
}

type JsonRecord = Record<string, unknown>;
interface Loaded {
  settings: WebSearchSettingsMirror;
  env: Record<string, string | undefined>;
  path: string;
}

function readConfig(path: string): JsonRecord {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : {};
  } catch {
    // Unreadable config: treat as empty for GET; PUT refuses instead of
    // silently clobbering whatever the user had there.
    return {};
  }
}

function writeConfig(path: string, config: JsonRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  // Atomic-enough: temp file + rename, so the extension never reads a torn write.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  renameSync(tmp, path);
}

export function createWebSearchRoutes(deps: WebSearchRoutesDeps): Hono {
  const { agent } = deps;
  /** pi's settings with the environment they read, or why they cannot be shown. */
  const load = async (): Promise<Loaded | { unavailable: string }> => {
    try {
      const settings = await loadWebSearchSettings(deps.importer);
      const env = deps.env ?? resolveWebSearchEnv(settings.envNames);
      return { settings, env, path: deps.configPath ?? settings.configPath(env) };
    } catch (error) {
      if (error instanceof WebSearchSettingsUnavailable) return { unavailable: error.message };
      throw error;
    }
  };

  const piConfigured = () =>
    (Boolean(agent.piProfilesJson) || (agent.backend || "claude") === "pi") && !deps.excluded?.();

  /**
   * The pi models in the picker. Malformed config cannot reach here —
   * createApp refuses to boot on it — but a throw would take the whole
   * settings card down over a label, so it degrades to an empty list.
   */
  const appliesTo = async (): Promise<string[]> => {
    try {
      const descriptor = await loadBackendDescriptor("pi", deps.importer);
      const parsed = descriptor.profileSchema.parse(agent.piProfilesJson ?? null, {
        occupiedProfiles: [],
      });
      return parsed.ok ? parsed.profiles.map((profile) => profile.label) : [];
    } catch {
      return [];
    }
  };

  const view = async ({ settings, env, path }: Loaded): Promise<WebSearchConfigView> => ({
    configured: true,
    ...settings.status(readConfig(path), env),
    appliesTo: await appliesTo(),
    unavailable: WEB_TOOL_UNAVAILABLE_FEATURES,
  });

  return new Hono()
    .get("/web-search", async (c) => {
      // Not-configured is a normal state, not an error: the client hides the
      // whole card (same convention as /pi-auth/providers).
      if (!piConfigured()) {
        return c.json({
          configured: false,
          order: [],
          overriddenBy: null,
          appliesTo: [],
          providers: [],
          unavailable: [],
        });
      }
      const loaded = await load();
      if ("unavailable" in loaded) return c.json({ error: loaded.unavailable }, 503);
      return c.json(await view(loaded));
    })
    .put("/web-search", requireJson(), async (c) => {
      if (!piConfigured()) {
        return c.json({ error: "The pi backend is not configured." }, 409);
      }
      const result = await readJsonBody(c).catch(() => null);
      if (result instanceof Response) return result;
      const body = result as {
        enabled?: unknown;
        apiKeys?: unknown;
        clearOverride?: unknown;
      } | null;
      if (!body || typeof body !== "object") {
        return c.json({ error: "Invalid body." }, 400);
      }

      const loaded = await load();
      if ("unavailable" in loaded) return c.json({ error: loaded.unavailable }, 503);
      const { settings, env, path } = loaded;
      if (existsSync(path)) {
        // A config that exists but does not parse must not be clobbered by a
        // settings save — that would eat hand-written provider config.
        try {
          JSON.parse(readFileSync(path, "utf-8"));
        } catch {
          return c.json(
            { error: `${path} exists but is not valid JSON — fix or remove it first.` },
            409,
          );
        }
      }
      const updated = settings.update(readConfig(path), body, env);
      if (!updated.ok) return c.json({ error: updated.error }, 400);
      writeConfig(path, updated.config);
      return c.json(await view(loaded));
    });
}

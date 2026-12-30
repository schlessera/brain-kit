import { Callout } from "@schlessera/brain-ui-kit";
import { useEffect, useRef, useState } from "react";
import type { WebSearchConfig } from "@schlessera/brain-ui-sdk/http";
import { useBrainUiRoot } from "../../root-context.js";
import { settingsCacheScope, settingsTabCache, writeSettingsTabCache } from "./settings-cache.js";
import { WebSearchChain } from "./web-search-chain.js";

/**
 * Web-search provider settings for the pi backend's web extension
 * (pi-web-access).
 *
 * Providers are toggles, not one choice: the enabled set becomes an ordered
 * chain, cheapest first, so ordinary searches run on a free provider and a
 * paid one is only reached when the cheap ones fail. The agent is told the
 * same list and can name a specific provider per search when a question
 * warrants it.
 *
 * This is the container (S6): it owns the load, the update round-trip, the
 * per-root lifetime guards and the "saved" flash, and hands everything on
 * screen to `WebSearchChain`. Renders nothing when the server reports pi as
 * not configured, so Accounts can show its combined empty state.
 */
export function WebSearchSection({
  active,
  onPresence,
}: {
  active: boolean;
  onPresence?: (present: boolean | null) => void;
}) {
  const root = useBrainUiRoot();
  const api = root.api;
  const lifetime = useRef(0);
  const listRequest = useRef(0);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cachedConfig = active ? settingsTabCache(root).webSearch : null;
  const [config, setConfig] = useState<WebSearchConfig | null>(() => cachedConfig);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [savedFlash, setSavedFlash] = useState(false);

  const [scope, setScope] = useState({ active, root, api, onPresence });
  if (
    scope.active !== active ||
    scope.root !== root ||
    scope.api !== api ||
    scope.onPresence !== onPresence
  ) {
    setScope({ active, root, api, onPresence });
    setConfig(cachedConfig);
    setError(null);
    setBusy(false);
    setOpenKey(null);
    setKeyDraft("");
    setSavedFlash(false);
  }

  useEffect(() => {
    const generation = ++lifetime.current;
    const cached = active ? settingsTabCache(root).webSearch : null;
    onPresence?.(cached ? cached.configured : null);
    if (active) {
      const request = ++listRequest.current;
      const cacheScope = settingsCacheScope(root);
      void api
        .webSearchConfig()
        .then((next) => {
          if (generation !== lifetime.current || request !== listRequest.current) return;
          writeSettingsTabCache(root, cacheScope, "webSearch", next);
          setConfig(next);
          onPresence?.(next.configured);
          setError(null);
        })
        .catch((err: unknown) => {
          if (generation === lifetime.current && request === listRequest.current) {
            setError(err instanceof Error ? err.message : "Could not load web-search settings");
            onPresence?.(true);
          }
        });
    }
    const invalidate = () => {
      lifetime.current++;
      if (flashTimer.current !== null) clearTimeout(flashTimer.current);
    };
    return invalidate;
  }, [active, root, api, onPresence]);

  async function update(change: {
    enabled?: Record<string, boolean>;
    apiKeys?: Record<string, string | null>;
    clearOverride?: boolean;
  }) {
    const generation = lifetime.current;
    const request = ++listRequest.current;
    const cacheScope = settingsCacheScope(root);
    setBusy(true);
    setError(null);
    try {
      const next = await api.webSearchUpdate(change);
      if (generation !== lifetime.current || request !== listRequest.current) return;
      writeSettingsTabCache(root, cacheScope, "webSearch", next);
      setConfig(next);
      if (change.apiKeys) {
        setKeyDraft("");
        setSavedFlash(true);
        if (flashTimer.current !== null) clearTimeout(flashTimer.current);
        flashTimer.current = setTimeout(() => {
          if (generation === lifetime.current) setSavedFlash(false);
        }, 2000);
      }
    } catch (err) {
      if (generation === lifetime.current)
        setError(err instanceof Error ? err.message : "Could not save web-search settings");
    } finally {
      if (generation === lifetime.current) setBusy(false);
    }
  }

  if (!config || !config.configured)
    return error ? (
      <div role="alert">
        <Callout tone="red" variant="banner" icon="failed" text={error} />
      </div>
    ) : null;

  return (
    <WebSearchChain
      config={config}
      busy={busy}
      error={error}
      openKey={openKey}
      keyDraft={keyDraft}
      savedFlash={savedFlash}
      onToggle={(id) => {
        const provider = config.providers.find((p) => p.id === id);
        if (provider) void update({ enabled: { [id]: !provider.enabled } });
      }}
      onToggleKey={(id) => {
        setKeyDraft("");
        setOpenKey(openKey === id ? null : id);
      }}
      onKeyDraft={setKeyDraft}
      onSaveKey={(id) => void update({ apiKeys: { [id]: keyDraft } })}
      onClearKey={(id) => void update({ apiKeys: { [id]: null } })}
      onClearOverride={() => void update({ clearOverride: true })}
    />
  );
}

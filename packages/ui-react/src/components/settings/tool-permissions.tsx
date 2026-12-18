import { useEffect, useRef, useState } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import { settingsCacheScope, settingsTabCache, writeSettingsTabCache } from "./settings-cache.js";
import { ToolPermissionsList } from "./tool-permissions-list.js";

/**
 * The user's remembered "always allow" tool grants — accumulated by the
 * approval cards' "Always allow" button, revocable here. Renders nothing
 * while the list is empty: the section only exists once there is something
 * to manage. This is the container (S7); `ToolPermissionsList` draws the
 * rows on the kit.
 */
export function ToolPermissionsSection({ active }: { active: boolean }) {
  const root = useBrainUiRoot();
  const api = root.api;
  const lifetime = useRef(0);
  const listRequest = useRef(0);
  const cachedTools = active ? settingsTabCache(root).toolPermissions : null;
  const [tools, setTools] = useState<string[]>(() => cachedTools ?? []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [scope, setScope] = useState({ active, root, api });
  if (scope.active !== active || scope.root !== root || scope.api !== api) {
    setScope({ active, root, api });
    setTools(cachedTools ?? []);
    setError(null);
    setBusy(null);
  }

  useEffect(() => {
    const generation = ++lifetime.current;
    if (active) {
      const request = ++listRequest.current;
      const current = () => generation === lifetime.current && request === listRequest.current;
      const cacheScope = settingsCacheScope(root);
      api
        .toolPermissions()
        .then(({ tools }) => {
          if (current()) {
            writeSettingsTabCache(root, cacheScope, "toolPermissions", tools);
            setTools(tools);
          }
        })
        .catch((err) => {
          if (current())
            setError(err instanceof Error ? err.message : "Could not load tool permissions");
        });
    }
    const invalidate = () => {
      lifetime.current++;
    };
    return invalidate;
  }, [active, root, api]);

  async function revoke(tool: string) {
    const generation = lifetime.current;
    const request = ++listRequest.current;
    const cacheScope = settingsCacheScope(root);
    setBusy(tool);
    setError(null);
    try {
      const { tools } = await api.toolPermissionRevoke(tool);
      if (generation === lifetime.current && request === listRequest.current) {
        writeSettingsTabCache(root, cacheScope, "toolPermissions", tools);
        setTools(tools);
      }
    } catch (err) {
      if (generation === lifetime.current)
        setError(err instanceof Error ? err.message : "Could not revoke");
    } finally {
      if (generation === lifetime.current) setBusy(null);
    }
  }

  if (tools.length === 0 && !error) return null;

  return (
    <ToolPermissionsList
      tools={tools}
      busy={busy}
      error={error}
      onRevoke={(tool) => void revoke(tool)}
    />
  );
}

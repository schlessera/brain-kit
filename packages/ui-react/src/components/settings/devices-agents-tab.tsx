import { AgentPolicyGroup } from "./agent-policy-group.js";
import { BuildFooter } from "./build-footer.js";
import { useEffect, useRef, useState } from "react";
import type { PrincipalSummary } from "../../lib/api-client.js";
import { useBrainApi, useBrainUiRoot } from "../../root-context.js";
import { formatRelativeTime } from "../../lib/format-time.js";
import { verifiedLogin } from "../../ws-client/startup.js";
import { useHostBuild } from "../../hooks/use-host-build.js";
import { usePrincipalStore } from "../../stores/principal-store.js";
import { PrincipalList } from "./principal-list.js";
import { settingsCacheScope, settingsTabCache, writeSettingsTabCache } from "./settings-cache.js";

const MAX_LABEL_LENGTH = 64;
const NOT_ENABLED = "Principal management is not enabled";

function displayLabel(label: string): string {
  return Array.from(label).slice(0, MAX_LABEL_LENGTH).join("");
}

/**
 * Active devices and delegated agents, with owner-only mint and revoke
 * controls. This is the container (S7): the principals request, the mint
 * through the principal store and the revoke with its confirm live here;
 * `PrincipalList` draws the list and the form on the kit.
 */
export function DevicesAgentsTab({ active }: { active: boolean }) {
  const api = useBrainApi();
  const root = useBrainUiRoot();
  const host = useHostBuild(active);
  const lifetime = useRef(0);
  const request = useRef(0);
  const cachedPrincipals = active ? settingsTabCache(root).principals : null;
  const [principals, setPrincipals] = useState<PrincipalSummary[]>(
    () => cachedPrincipals?.principals ?? [],
  );
  const [loading, setLoading] = useState(() => active && cachedPrincipals === null);
  const [enabled, setEnabled] = useState(() => cachedPrincipals?.enabled ?? true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [ttlDays, setTtlDays] = useState(7);
  const busy = usePrincipalStore((state) => state.mintPending);
  const mintError = usePrincipalStore((state) => state.mintError);
  const oneTimeCredential = usePrincipalStore((state) => state.oneTimeCredential);
  const mintAgent = usePrincipalStore((state) => state.mintAgent);

  const [reloadCount, setReloadCount] = useState(0);
  const [scope, setScope] = useState({ active, api, root });
  if (scope.active !== active || scope.api !== api || scope.root !== root) {
    setScope({ active, api, root });
    setPrincipals(cachedPrincipals?.principals ?? []);
    setLoading(active && cachedPrincipals === null);
    setEnabled(cachedPrincipals?.enabled ?? true);
    setLoadFailed(false);
    setError(null);
    setLabel("");
    setTtlDays(7);
  }
  const [prevCredential, setPrevCredential] = useState(oneTimeCredential);
  if (prevCredential !== oneTimeCredential) {
    setPrevCredential(oneTimeCredential);
    if (oneTimeCredential) {
      setLabel("");
      if (active) {
        setLoadFailed(false);
        setError(null);
        setReloadCount((n) => n + 1);
      }
    }
  }

  useEffect(() => {
    lifetime.current++;
    const invalidate = () => {
      lifetime.current++;
    };
    return invalidate;
  }, [active, api]);

  useEffect(() => {
    if (!active) return;
    const generation = lifetime.current;
    const token = ++request.current;
    const cacheScope = settingsCacheScope(root);
    const current = () => generation === lifetime.current && token === request.current;
    void api
      .principals()
      .then((data) => {
        if (!current()) return;
        writeSettingsTabCache(root, cacheScope, "principals", {
          principals: data.principals,
          enabled: true,
        });
        setPrincipals(data.principals);
        setEnabled(true);
      })
      .catch((err: unknown) => {
        if (!current()) return;
        setPrincipals([]);
        if (err instanceof Error && err.message === NOT_ENABLED) {
          writeSettingsTabCache(root, cacheScope, "principals", {
            principals: [],
            enabled: false,
          });
          setEnabled(false);
        } else {
          setEnabled(true);
          setLoadFailed(true);
          setError(err instanceof Error ? err.message : "Could not load devices and agents");
        }
      })
      .finally(() => {
        if (current()) setLoading(false);
      });
  }, [active, api, root, reloadCount]);

  function onMint() {
    const trimmed = label.trim();
    if (!trimmed || busy) return;
    setError(null);
    void mintAgent(trimmed, ttlDays);
  }

  async function onRevoke(principal: PrincipalSummary) {
    const consequence = principal.is_own
      ? "This device will be signed out immediately, and you will return to sign in."
      : principal.kind === "agent"
        ? "That agent will lose access immediately."
        : "That device will be signed out immediately.";
    if (!window.confirm(`${consequence} You can't undo this.`)) return;

    const generation = lifetime.current;
    request.current++;
    const cacheScope = settingsCacheScope(root);
    setError(null);
    // Read it first: the lock can end this page's login during the request.
    const login = verifiedLogin(root)?.principal;
    try {
      await api.principalRevoke(principal.id);
      if (generation !== lifetime.current) return;
      setPrincipals((rows) => {
        const next = rows.filter((row) => row.id !== principal.id);
        writeSettingsTabCache(root, cacheScope, "principals", {
          principals: next,
          enabled: true,
        });
        return next;
      });
      if (principal.is_own) {
        // This device's principal is gone: its queued answers must not
        // replay under whoever signs in next (#910). Another tab may already
        // have signed in again, and keeps its own.
        await root.answers.logout(false, login);
        window.location.reload();
      }
    } catch (err) {
      if (generation !== lifetime.current) return;
      setError(err instanceof Error ? err.message : "Could not revoke access");
    }
  }

  return (
    <PrincipalList
      state={loading ? "loading" : !enabled ? "unavailable" : loadFailed ? "error" : "ready"}
      principals={principals.map((principal) => ({
        id: principal.id,
        label: displayLabel(principal.label),
        kind: principal.kind,
        isOwn: principal.is_own,
        created: formatRelativeTime(principal.created_at),
        lastSeen: principal.last_seen_at ? formatRelativeTime(principal.last_seen_at) : "Never",
        expires: formatRelativeTime(principal.expires_at),
      }))}
      error={error ?? mintError}
      label={label}
      ttlDays={ttlDays}
      minting={busy}
      onLabel={setLabel}
      onTtlDays={setTtlDays}
      onMint={onMint}
      onRevoke={(id) => {
        const principal = principals.find((row) => row.id === id);
        if (principal) void onRevoke(principal);
      }}
    >
      <div className="mt-4">
        <BuildFooter host={host} />
      </div>
      <AgentPolicyGroup active={active} />
    </PrincipalList>
  );
}

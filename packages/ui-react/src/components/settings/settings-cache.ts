import type {
  AgentPolicyRead,
  LivePersonaStatus,
  LivePersonaSummary,
  ModelCatalogResponse,
  PasskeySummary,
} from "@schlessera/brain-ui-sdk/protocol";
import type { PrincipalSummary } from "../../lib/api-client.js";
import type {
  PiAuthProviderStatus,
  SkillEntry,
  WebSearchConfig,
} from "@schlessera/brain-ui-sdk/http";
import type { BrainUiRoot } from "../../root.js";
import {
  createModuleSettingsSession,
  settingsDirty,
  type ModuleSettingsSessionStore,
} from "./module-settings-state.js";

interface SettingsTabCache {
  models: ModelCatalogResponse | null;
  skills: SkillEntry[] | null;
  passkeys: { credentials: PasskeySummary[]; passkeyMode: boolean } | null;
  principals: { principals: PrincipalSummary[]; enabled: boolean } | null;
  piProviders: PiAuthProviderStatus[] | null;
  webSearch: WebSearchConfig | null;
  toolPermissions: string[] | null;
  agentPolicy: AgentPolicyRead | null;
  personas: {
    personas: LivePersonaSummary[];
    selection: { value: string; revision: number };
    status: LivePersonaStatus;
  } | null;
}

interface RootSettingsBucket {
  scope: string;
  moduleSession: ModuleSettingsSessionStore;
  tabs: SettingsTabCache;
  listPrefetch: Promise<void> | null;
  settingsPrefetch: Map<string, Promise<void>>;
}

function emptyTabCache(): SettingsTabCache {
  return {
    models: null,
    skills: null,
    passkeys: null,
    principals: null,
    piProviders: null,
    webSearch: null,
    toolPermissions: null,
    agentPolicy: null,
    personas: null,
  };
}

const EMPTY_TAB_CACHE: Readonly<SettingsTabCache> = Object.freeze(emptyTabCache());

const buckets = new WeakMap<object, RootSettingsBucket>();

function cacheAllowed(root: BrainUiRoot): boolean {
  if (root.authLock.state.getState().phase !== "active") return false;
  const vpnStatus = root.stores.connection.getState().vpnStatus;
  return vpnStatus !== "forbidden" && vpnStatus !== "unauthorized";
}

/** Opaque scope token combining auth epoch and connected account key. */
export function settingsCacheScope(root: BrainUiRoot): string {
  const accountKey = root.stores.connection.getState().accountKey;
  return `${root.authLock.epoch()}:${accountKey ?? ""}`;
}

function resetBucket(bucket: RootSettingsBucket, scope: string) {
  bucket.scope = scope;
  bucket.moduleSession = createModuleSettingsSession();
  bucket.tabs = emptyTabCache();
  bucket.listPrefetch = null;
  bucket.settingsPrefetch.clear();
}

function bucketFor(root: BrainUiRoot): RootSettingsBucket {
  const scope = settingsCacheScope(root);
  let found = buckets.get(root.stores);
  if (!found) {
    found = {
      scope,
      moduleSession: createModuleSettingsSession(),
      tabs: emptyTabCache(),
      listPrefetch: null,
      settingsPrefetch: new Map(),
    };
    const bucket = found;
    buckets.set(root.stores, bucket);
    root.authLock.state.subscribe((state) => {
      if (state.phase !== "active") {
        resetBucket(bucket, settingsCacheScope(root));
      }
    });
    root.stores.connection.subscribe((state) => {
      const nextScope = `${root.authLock.epoch()}:${state.accountKey ?? ""}`;
      if (
        state.vpnStatus === "forbidden" ||
        state.vpnStatus === "unauthorized" ||
        nextScope !== bucket.scope
      ) {
        resetBucket(bucket, nextScope);
      }
    });
    return bucket;
  }
  if (!cacheAllowed(root) || found.scope !== scope) {
    resetBucket(found, scope);
  }
  return found;
}

/**
 * Root- and auth-scope-bound module settings session. Survives closing and
 * reopening Settings, responsive drawer/pane transitions, and page changes
 * while clearing automatically on auth lock, account change, or root replacement.
 */
export function moduleSettingsSession(root: BrainUiRoot): ModuleSettingsSessionStore {
  return bucketFor(root).moduleSession;
}

/** Root- and auth-scope-bound stale-while-revalidate cache for Settings tabs. */
export function settingsTabCache(root: BrainUiRoot): Readonly<SettingsTabCache> {
  if (!cacheAllowed(root)) return EMPTY_TAB_CACHE;
  return bucketFor(root).tabs;
}

/**
 * Write one tab entry only while the root stays active on the auth epoch and
 * account key that started the request, so an in-flight response or AbortError
 * after lock/expire/account-switch can never repopulate a cleared cache.
 */
export function writeSettingsTabCache<K extends keyof SettingsTabCache>(
  root: BrainUiRoot,
  scope: string,
  key: K,
  value: SettingsTabCache[K],
): void {
  if (!cacheAllowed(root) || settingsCacheScope(root) !== scope) {
    return;
  }
  bucketFor(root).tabs[key] = value;
}

/**
 * Warm the module list in the background (for pointer intent on the Modules
 * tab). Silently ignored on error; never overwrites active or dirty editor
 * state, and drops its answer if the auth epoch or account moved on meanwhile.
 */
export function prefetchModulesList(root: BrainUiRoot): Promise<void> {
  if (!cacheAllowed(root)) return Promise.resolve();
  const bucket = bucketFor(root);
  const store = bucket.moduleSession;
  if (store.getState().loaded || store.getState().loading) return Promise.resolve();
  if (bucket.listPrefetch) return bucket.listPrefetch;

  const scope = bucket.scope;
  const run = root.api
    .modulesList()
    .then((result) => {
      if (!cacheAllowed(root) || bucket.scope !== scope || settingsCacheScope(root) !== scope) {
        return;
      }
      const state = store.getState();
      if (state.loaded || state.busy || settingsDirty(state)) return;
      store.setState({ modules: result.enabled, loaded: true, loading: false, error: null });
    })
    .catch(() => {
      /* Prefetch failures never surface stale errors before activation. */
    })
    .finally(() => {
      if (bucket.listPrefetch === run) bucket.listPrefetch = null;
    });
  bucket.listPrefetch = run;
  return run;
}

/**
 * Warm one module's settings snapshot in the background (for pointer hover on
 * a module card). Silently ignored on error and dropped on auth/account change.
 */
export function prefetchModuleSettings(root: BrainUiRoot, name: string): Promise<void> {
  if (!cacheAllowed(root)) return Promise.resolve();
  const bucket = bucketFor(root);
  const store = bucket.moduleSession;
  if (store.getState().snapshots[name]) return Promise.resolve();
  const existing = bucket.settingsPrefetch.get(name);
  if (existing) return existing;

  const scope = bucket.scope;
  const startGeneration = store.getState().generation;
  const run = root.api
    .moduleSettings(name)
    .then((snapshot) => {
      if (!cacheAllowed(root) || bucket.scope !== scope || settingsCacheScope(root) !== scope) {
        return;
      }
      store.setState((state) => {
        if (state.generation !== startGeneration || state.snapshots[name]) return state;
        return { snapshots: { ...state.snapshots, [name]: snapshot } };
      });
    })
    .catch(() => {
      /* Prefetch failures never surface before explicit open. */
    })
    .finally(() => {
      if (bucket.settingsPrefetch.get(name) === run) bucket.settingsPrefetch.delete(name);
    });
  bucket.settingsPrefetch.set(name, run);
  return run;
}

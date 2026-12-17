import type {
  AgentPolicyRead,
  LivePersonaStatus,
  LivePersonaSummary,
  ModelCatalogResponse,
  PasskeySummary,
} from "@schlessera/brain-ui-sdk/protocol";
import type {
  PiAuthProviderStatus,
  PrincipalSummary,
  SkillEntry,
  WebSearchConfig,
} from "../../lib/api-client.js";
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
  epoch: number;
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

function resetBucket(bucket: RootSettingsBucket, epoch: number) {
  bucket.epoch = epoch;
  bucket.moduleSession = createModuleSettingsSession();
  bucket.tabs = emptyTabCache();
  bucket.listPrefetch = null;
  bucket.settingsPrefetch.clear();
}

function bucketFor(root: BrainUiRoot): RootSettingsBucket {
  const epoch = root.authLock.epoch();
  let found = buckets.get(root.stores);
  if (!found) {
    found = {
      epoch,
      moduleSession: createModuleSettingsSession(),
      tabs: emptyTabCache(),
      listPrefetch: null,
      settingsPrefetch: new Map(),
    };
    const bucket = found;
    buckets.set(root.stores, bucket);
    root.authLock.state.subscribe((state) => {
      if (state.phase !== "active") {
        resetBucket(bucket, root.authLock.epoch());
      }
    });
    return bucket;
  }
  if (found.epoch !== epoch) {
    resetBucket(found, epoch);
  }
  return found;
}

/**
 * Root- and auth-epoch-scoped module settings session. Survives closing and
 * reopening Settings, responsive drawer/pane transitions, and page changes
 * while clearing automatically on auth lock or root replacement.
 */
export function moduleSettingsSession(root: BrainUiRoot): ModuleSettingsSessionStore {
  return bucketFor(root).moduleSession;
}

/** Root- and auth-epoch-scoped stale-while-revalidate cache for Settings tabs. */
export function settingsTabCache(root: BrainUiRoot): Readonly<SettingsTabCache> {
  if (root.authLock.state.getState().phase !== "active") return EMPTY_TAB_CACHE;
  return bucketFor(root).tabs;
}

/**
 * Write one tab entry only while the root stays active on the auth epoch that
 * started the request, so an in-flight response or AbortError after lock/expire
 * can never repopulate a cleared cache.
 */
export function writeSettingsTabCache<K extends keyof SettingsTabCache>(
  root: BrainUiRoot,
  epoch: number,
  key: K,
  value: SettingsTabCache[K],
): void {
  if (root.authLock.state.getState().phase !== "active" || root.authLock.epoch() !== epoch) {
    return;
  }
  bucketFor(root).tabs[key] = value;
}

/**
 * Warm the module list in the background (for pointer intent on the Modules
 * tab). Silently ignored on error; never overwrites active or dirty editor
 * state, and drops its answer if the auth epoch moved on meanwhile.
 */
export function prefetchModulesList(root: BrainUiRoot): Promise<void> {
  if (root.authLock.state.getState().phase !== "active") return Promise.resolve();
  const bucket = bucketFor(root);
  const store = bucket.moduleSession;
  if (store.getState().loaded || store.getState().loading) return Promise.resolve();
  if (bucket.listPrefetch) return bucket.listPrefetch;

  const epoch = bucket.epoch;
  const run = root.api
    .modulesList()
    .then((result) => {
      if (
        bucket.epoch !== epoch ||
        root.authLock.epoch() !== epoch ||
        root.authLock.state.getState().phase !== "active"
      ) {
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
 * a module card). Silently ignored on error and dropped on auth epoch change.
 */
export function prefetchModuleSettings(root: BrainUiRoot, name: string): Promise<void> {
  if (root.authLock.state.getState().phase !== "active") return Promise.resolve();
  const bucket = bucketFor(root);
  const store = bucket.moduleSession;
  if (store.getState().snapshots[name]) return Promise.resolve();
  const existing = bucket.settingsPrefetch.get(name);
  if (existing) return existing;

  const epoch = bucket.epoch;
  const startGeneration = store.getState().generation;
  const run = root.api
    .moduleSettings(name)
    .then((snapshot) => {
      if (
        bucket.epoch !== epoch ||
        root.authLock.epoch() !== epoch ||
        root.authLock.state.getState().phase !== "active"
      ) {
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

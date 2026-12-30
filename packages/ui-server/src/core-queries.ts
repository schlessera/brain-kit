/** Per-app, lazy feature verdicts for the supported optional query entry. */
import { INDEX_DIR } from "@schlessera/brain-common/internal/index-location";
import type { Logger } from "@opentelemetry/api-logs";
import { join } from "node:path";
import {
  CORE_PACKAGE,
  coreRange,
  operations,
  resolveCore,
  type CoreRefusal,
  type Resolved,
} from "./core-peer.js";
export {
  CORE_PACKAGE,
  inside,
  setCoreModuleLoaderForTesting,
  type CoreModuleLoader,
} from "./core-peer.js";
import type {
  GraphMaintenanceResponse,
  GraphMetaResponse,
  GraphSubgraphResponse,
} from "@schlessera/brain-ui-sdk/protocol";

export const CORE_QUERIES_RANGE = coreRange("queries");

export type QueryCode =
  | "missing_index"
  | "incompatible_index"
  | "corrupt_index"
  | "busy_index"
  | "unavailable_index"
  | "not_computed"
  | "not_found"
  | "invalid_input";

export type QueryResult<T> =
  | { ok: true; value: T; snapshot: { schemaVersion: number; newestIndexedAt: string | null } }
  | { ok: false; error: { code: QueryCode; retryable: boolean } };

interface Root {
  brainPath: string;
}

/** The five drawn-graph operations the graph routes call. */
export interface GraphQueries {
  readGraphMeta(opts: Root): QueryResult<GraphMetaResponse>;
  readGraphClusters(
    opts: Root & { community?: number; includeIsolates?: boolean },
  ): QueryResult<GraphSubgraphResponse>;
  readGraphNeighborhood(
    opts: Root & { center: string; depth?: number; direction?: "in" | "out" | "both" },
  ): QueryResult<GraphSubgraphResponse>;
  readGraphDiscovery(
    opts: Root & { root?: string; direction?: "out" | "both"; maxDepth?: number },
  ): QueryResult<GraphSubgraphResponse>;
  readGraphMaintenance(
    opts: Root & { staleDays?: number; now?: string },
  ): QueryResult<GraphMaintenanceResponse>;
}

/** The vocabulary operation the keyterm builder calls. */
export interface VoiceQueries {
  readVoiceVocabulary(
    opts: Root & { limit: number },
  ): QueryResult<{ terms: string[]; extractorVersion: number }>;
}

interface StorageQueries {
  readStorageReferences(
    opts: Root & { path: string },
  ): QueryResult<{ sources: Array<{ path: string; indexedAt: string }>; truncated: boolean }>;
}

const GRAPH_OPERATIONS = [
  "readGraphMeta",
  "readGraphClusters",
  "readGraphNeighborhood",
  "readGraphDiscovery",
  "readGraphMaintenance",
] as const satisfies readonly (keyof GraphQueries)[];
const VOICE_OPERATIONS = ["readVoiceVocabulary"] as const satisfies readonly (keyof VoiceQueries)[];

type CoreCapability<T> = { ok: true; queries: T } | { ok: false; reason: CoreRefusal };

/** One app's lazily resolved, cached view of core's query entry. */
export interface CoreQueryAccess {
  graph(): CoreCapability<GraphQueries>;
  voice(): CoreCapability<VoiceQueries>;
  storage?(): CoreCapability<StorageQueries>;
}

function feature<T>(resolved: Resolved, names: readonly (keyof T & string)[]): CoreCapability<T> {
  const result = operations<T>(resolved, names);
  return result.ok
    ? { ok: true, queries: result.value }
    : { ok: false, reason: result.reason };
}

/**
 * Through 0.43.1 core opened `<brainPath>/brain.db` and used `brainPath` for
 * nothing else. 0.44.0 moved the index to {@link INDEX_DIR}. Given the brain
 * root, an older reader would miss the current index or serve a stale
 * root-level copy, so it gets the index directory as its root. Core still
 * decides whether it can read the index it finds there.
 */
function atIndexLocation<T extends object>(
  capability: CoreCapability<T>,
  resolved: Resolved,
): CoreCapability<T> {
  if (!capability.ok || !resolved.ok || !Bun.semver.satisfies(resolved.version, "<0.44.0"))
    return capability;
  const queries = Object.fromEntries(
    Object.entries(capability.queries).map(([name, read]: [string, (opts: Root) => unknown]) => [
      name,
      (opts: Root) => read({ ...opts, brainPath: join(opts.brainPath, INDEX_DIR) }),
    ]),
  );
  return { ok: true, queries: queries as T };
}

/**
 * Create an access object. Nothing resolves until a feature is first asked
 * for; the verdict — usable or not — is then kept for the access's lifetime,
 * so a host that installs core restarts the server to pick it up.
 */
export function createCoreQueryAccess(options: { log?: Logger } = {}): CoreQueryAccess {
  let resolved: Resolved | undefined;
  let references: Resolved | undefined;
  let graph: CoreCapability<GraphQueries> | undefined;
  let voice: CoreCapability<VoiceQueries> | undefined;
  let storage: CoreCapability<StorageQueries> | undefined;
  const reported = new Set<string>();

  const entry = (): Resolved => {
    resolved ??= resolveCore("queries");
    return resolved;
  };
  const report = <T>(
    name: "graph" | "voice" | "storage",
    capability: CoreCapability<T>,
  ): CoreCapability<T> => {
    if (!capability.ok && !reported.has(name)) {
      reported.add(name);
      const source = name === "storage" ? references : resolved;
      const version = source && !source.ok ? source.version : undefined;
      const range = name === "storage" ? coreRange("references") : CORE_QUERIES_RANGE;
      options.log?.emit({
        severityText: "WARN",
        body:
          `${name === "graph" ? "graph view" : name === "storage" ? "Storage reference evidence" : "index-derived voice vocabulary"} unavailable: ` +
          `install ${CORE_PACKAGE} ${range} alongside this server`,
        attributes: {
          "core.reason": capability.reason,
          "core.required": range,
          ...(version ? { "core.version": version } : {}),
        },
      });
    }
    return capability;
  };

  return {
    storage: () =>
      (storage ??= report(
        "storage",
        feature<StorageQueries>((references ??= resolveCore("references")), [
          "readStorageReferences",
        ]),
      )),
    graph: () =>
      (graph ??= report(
        "graph",
        atIndexLocation(feature<GraphQueries>(entry(), GRAPH_OPERATIONS), entry()),
      )),
    voice: () =>
      (voice ??= report(
        "voice",
        atIndexLocation(feature<VoiceQueries>(entry(), VOICE_OPERATIONS), entry()),
      )),
  };
}

let processAccess: CoreQueryAccess | undefined;
/**
 * The access used by callers that are not handed one — the exported
 * `buildKeyterms` run from a deployment script, for instance. One per process.
 */
export function defaultCoreQueryAccess(): CoreQueryAccess {
  processAccess ??= createCoreQueryAccess();
  return processAccess;
}

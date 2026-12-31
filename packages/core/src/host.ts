/**
 * Concrete operations for hosts. The caller owns authorization, document
 * reads and writes, and the execution boundary for brain configuration.
 * Database handles stay inside the operation that opens them.
 *
 * @experimental Until 1.0, under the shared integration contract.
 */
import { initContext } from "./lib/context.js";
import { openDatabase } from "./lib/db.js";
import { prepareIngest, type IngestOutcome } from "./lib/ingestion.js";
import { indexAll } from "./lib/indexer.js";
import type { IngestInput } from "./lib/types.js";
import type { HygieneFinding, HygieneLogEntry } from "./lib/hygiene.js";
import {
  type HygieneNextResult,
  REVIEW_SEVERITY,
  REVIEW_URGENCY,
  reviewUrgency,
  selectHygieneNext as selectNext,
} from "./lib/hygiene-next.js";
import { createApifySitePermission as createPermission } from "./lib/apify/site-permission.js";
import { COMPUTE_PROVIDERS } from "./lib/registry.js";
import type { BrainConfig } from "./lib/config.js";
import type {
  ComputeApproval,
  ComputeBudget,
  ComputeCaller,
  ComputePlan,
} from "./lib/compute/index.js";
import { createComputeOps, type HostedComputeOps } from "./lib/ops/compute.js";

export { relevanceOnArchive } from "./lib/archiver.js";
export { updateDocument } from "./lib/frontmatter-edit.js";
export type { IngestInput } from "./lib/types.js";

/** Plan only. The caller rechecks the base before committing the returned text. */
export async function planCapture(
  root: string,
  input: IngestInput,
  readDocument: (path: string) => string | null,
  readonlyIndex: boolean = false,
): Promise<{
  path: string;
  content: string;
  baseContent: string | null;
  outcome: Omit<IngestOutcome, "indexed" | "indexError">;
}> {
  const { dbPath, taxonomy } = await initContext({ root });
  const db = openDatabase(dbPath, readonlyIndex ? { readonly: true } : undefined);
  try {
    return prepareIngest(input, db, { root, taxonomy, readDocument });
  } finally {
    db.close();
  }
}

async function refreshIndex(
  root: string,
  paths: readonly string[] | undefined,
  pruneCaches: boolean,
): Promise<void> {
  const { dbPath, taxonomy } = await initContext({ root });
  const db = openDatabase(dbPath);
  try {
    await indexAll(db, {
      root,
      taxonomy,
      quiet: true,
      force: false,
      pruneCaches,
      ...(paths ? { paths: [...paths] } : {}),
    });
  } finally {
    db.close();
  }
}

/** Refresh committed Markdown, falling back to a full scan when required. */
export async function indexBrain(root: string, paths?: readonly string[]): Promise<void> {
  await refreshIndex(root, paths, true);
}

/**
 * `indexBrain` for a root whose generated-text caches are not the host's to
 * change: it moves none out of the root and drops no line from any of them.
 * A name of its own, because a release that lacks it can be refused, while an
 * option to `indexBrain` would be ignored there.
 */
export async function indexBrainKeepingCaches(
  root: string,
  paths?: readonly string[],
): Promise<void> {
  await refreshIndex(root, paths, false);
}

export { canonicalFindings } from "./lib/hygiene.js";

/** Select the next host-owned finding using core's review order. */
export function selectHygieneNext(
  root: string,
  findings: Map<string, HygieneFinding>,
  entries: HygieneLogEntry[],
  now: Date,
  findingId?: string,
): HygieneNextResult {
  return selectNext(root, findings, entries, now, findingId);
}

/** Ordinals for merging host and CLI review queues, lowest first. */
export function hygieneReviewRank(
  severity: string | null,
  urgency: string | null,
): [number, number] {
  const level =
    severity && Object.hasOwn(REVIEW_SEVERITY, severity)
      ? (severity as keyof typeof REVIEW_SEVERITY)
      : "unknown";
  return [REVIEW_SEVERITY[level], REVIEW_URGENCY[reviewUrgency(urgency)]];
}

/** One public-address robots checker and cache per host. Core's internal test option never reaches it. */
export const createApifySitePermission: () => (
  url: string,
  signal?: AbortSignal,
) => Promise<boolean> = () => createPermission();

export type { ComputeBudget, ComputeCaller, ComputePlan } from "./lib/compute/index.js";
export type { ComputeJobOutput } from "./lib/ops/compute.js";

/** Inspect one built-in's package without exposing the mutable registry. */
export async function computeBuiltinInfo(
  name: string,
): Promise<{ remoteExpiry: boolean; defaultKeyEnv: string | null } | undefined> {
  const entry = Object.hasOwn(COMPUTE_PROVIDERS, name) ? COMPUTE_PROVIDERS[name] : undefined;
  if (!entry) return undefined;
  const { provider, keyEnv } = await entry.load();
  return {
    remoteExpiry: provider.capabilities.remoteExpiry === true,
    defaultKeyEnv: keyEnv ?? null,
  };
}

export interface HostedComputeOptions {
  root: string;
  config: { compute: NonNullable<BrainConfig["compute"]> };
  caller: ComputeCaller;
  env: NodeJS.ProcessEnv;
  serviceOptions: { stateDir: string };
  hosted: {
    sourcePolicy: { providers: Array<{ paths: string[]; types?: string[]; allow: string[] }> };
    approve: (
      plan: ComputePlan,
      caller: ComputeCaller,
    ) => Promise<ComputeApproval> | ComputeApproval;
    budget: ComputeBudget;
    recheck?: (caller: ComputeCaller) => boolean | Promise<boolean>;
  };
}

export type { HostedComputeOps } from "./lib/ops/compute.js";

/** The caller supplies admission and accounting. CLI recovery stays with the CLI. */
export function createHostedComputeOps(options: HostedComputeOptions): HostedComputeOps {
  const { health, plan, run, status, cancel, collect, abandonHosted } = createComputeOps(options);
  return {
    health,
    plan,
    run,
    status,
    cancel,
    collect,
    ...(abandonHosted ? { abandonHosted } : {}),
  };
}

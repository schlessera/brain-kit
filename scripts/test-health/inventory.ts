/**
 * One row per test file: where it runs, what it costs and which blob it is.
 * The audit unit is the file. A file that several browser projects execute
 * (a story in light and dark) is still one thing to read, so its execution
 * instances are folded into the row.
 *
 * Product files come from the existing discovery (`proofInventory`,
 * scripts/proof-inventory.ts), so this never keeps a second list of tests.
 * The experiment tier is added because it is release-gated proof too.
 */
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { git } from "../lib/git";
import type { InventoryRow } from "../proof-inventory";

const INVENTORY_GIT = {
  error: (args: readonly string[], _code: number | null, stderr: string) =>
    `git ${args[0]}: ${stderr.trim()}`,
} as const;

export type Tier = "fast" | "unit" | "runtime" | "browser" | "layout" | "endurance" | "experiment";
type Runner = "bun" | "visual";

/** Position in the pyramid: a higher level costs more per assertion. */
export const TIER_LEVEL: Readonly<Record<Tier, number>> = {
  fast: 1,
  unit: 1,
  experiment: 1,
  runtime: 2,
  browser: 3,
  layout: 3,
  endurance: 4,
};

interface Instance {
  key: string;
  file: string;
  domain: string;
  scenarios: number;
  assertions: number;
  /** The shared suite whose cells this file runs (scripts/test-suites.json), if it is an entry of one. */
  suite?: string | null;
  measuredSeconds: number | null;
}
export interface Row {
  file: string;
  /** The workspace directory, `root` for `tests/`, or `experiments`. One batch stays inside one package. */
  package: string;
  tier: Tier;
  runner: Runner;
  /** Vitest projects that execute the file; empty for Bun tests. */
  projects: string[];
  scenarios: number;
  assertions: number;
  /** The file's identity (`identityOf`): its git blob id, joined with its suite's for an entry. */
  blob: string;
  /** The shared suite whose cells this entry runs; absent for every other file. */
  suite?: string;
  costSeconds: number | null;
}
export interface Inventory {
  sha: string;
  rows: Row[];
  undiscovered: string[];
}

/** Source of execution instances; injectable so a fixture repository needs no Vitest configuration. */
export type Discover = (root: string) => Promise<Instance[]> | Instance[];

const RUNTIME_NAME = /(?:-runtime|\.native)\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_LIKE =
  /(?:(?:\.test|\.spec|_test|_spec)\.(?:[cm]?[jt]s|[jt]sx)|\.(?:layout|offline|endurance|visual|pointer)\.tsx|\.stories\.tsx)$/;

function packageOf(file: string): string {
  const parts = file.split("/");
  if (parts[0] === "packages" && parts.length > 2) return parts[1]!;
  return parts[0] === "experiments" ? "experiments" : "root";
}

function tierOf(file: string, domains: readonly string[]): Tier {
  if (file.startsWith("experiments/")) return "experiment";
  if (domains.includes("endurance")) return "endurance";
  if (domains.includes("layout")) return "layout";
  if (domains.includes("browser")) return "browser";
  if (RUNTIME_NAME.test(file)) return "runtime";
  return domains.includes("fast") ? "fast" : "unit";
}

/**
 * A row's identity, what an audit records as `blobBefore`/`blobAfter` and
 * `fileState` compares (scripts/test-health/select.ts): the file's git blob
 * id, or for an entry of a shared suite (scripts/test-suites.json, #5808) its
 * blob and the suite's joined by `+`, so an edit to either makes the audit
 * stale. Null when the file itself has no blob.
 */
export function identityOf(
  file: string,
  suite: string | null | undefined,
  blobOf: (path: string) => string | null | undefined,
): string | null {
  const own = blobOf(file);
  if (!own) return null;
  const shared = suite ? blobOf(suite) : null;
  return shared ? `${own}+${shared}` : own;
}

/** The git blob ids an identity joins: one for a plain file, the entry's and its suite's for an entry. */
export const identityBlobs = (identity: string): string[] => identity.split("+");

/** A product inventory row as one execution instance: an entry counts its suite's declarations and assertions too. */
export function instanceOf(row: InventoryRow, measuredSeconds: number | null): Instance {
  return {
    key: row.key,
    file: row.file,
    domain: row.domain,
    scenarios: row.scenarios.length + (row.suite?.scenarios.length ?? 0),
    assertions: row.assertions.length + (row.suite?.assertions.length ?? 0),
    suite: row.suite?.file ?? null,
    measuredSeconds,
  };
}

/** Blob ids of the working tree's files as git would store them. */
export function blobsOf(root: string, files: readonly string[]): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of git(root, ["ls-files", "-s", "-z"], INVENTORY_GIT)
    .split("\0")
    .filter(Boolean)) {
    const [meta, path] = entry.split("\t");
    if (path) blobs.set(path, meta!.split(" ")[1]!);
  }
  const dirty = new Set(
    git(root, ["status", "--porcelain", "-z", "--untracked-files=all"], INVENTORY_GIT)
      .split("\0")
      .filter(Boolean)
      .map((line) => line.slice(3)),
  );
  const rehash = files
    .filter((file) => dirty.has(file) || !blobs.has(file))
    .filter((file) => existsSync(join(root, file)));
  if (rehash.length) {
    const ids = git(root, ["hash-object", "--", ...rehash], INVENTORY_GIT)
      .split("\n")
      .filter(Boolean);
    rehash.forEach((file, index) => blobs.set(file, ids[index]!));
  }
  return blobs;
}

async function productInstances(root: string): Promise<Instance[]> {
  const { proofInventory, sourceAssertions } = await import("../proof-inventory");
  const { discoverTests } = await import("../test-shards");
  const { FILE_COST_SECONDS } = await import("../test-shards");
  const inventory = await proofInventory(root);
  const product: Instance[] = inventory.rows.map((row) =>
    instanceOf(
      row,
      row.key.startsWith("bun::") ? (FILE_COST_SECONDS[row.file] ?? null) : row.measuredSeconds,
    ),
  );
  const experiments = existsSync(join(root, "experiments"))
    ? discoverTests(root, ["experiments"])
    : [];
  return [
    ...product,
    ...experiments.map((file) => {
      const counts = sourceAssertions(readFileSync(join(root, file), "utf8"), file);
      return {
        key: `bun::${file}`,
        file,
        domain: "experiment",
        scenarios: counts.scenarios.length,
        assertions: counts.assertions.length,
        measuredSeconds: null,
      };
    }),
  ];
}

async function buildInventory(
  root: string,
  discover: Discover = productInstances,
): Promise<Inventory> {
  const instances = await discover(root);
  const byFile = new Map<string, Instance[]>();
  for (const instance of instances)
    byFile.set(instance.file, [...(byFile.get(instance.file) ?? []), instance]);
  const files = [...byFile.keys()].sort();
  const suites = new Map(
    instances.flatMap((instance) =>
      instance.suite ? [[instance.file, instance.suite] as const] : [],
    ),
  );
  const blobs = blobsOf(root, [...new Set([...files, ...suites.values()])]);
  const rows = files.map((file): Row => {
    const group = byFile.get(file)!;
    const projects = group
      .map((instance) => instance.key.split("::")[0]!)
      .filter((project) => project !== "bun")
      .sort();
    const costs = group
      .map((instance) => instance.measuredSeconds)
      .filter((value): value is number => value !== null);
    const suite = suites.get(file);
    const blob = identityOf(file, suite, (path) => blobs.get(path));
    if (!blob) throw new Error(`No blob for discovered test ${file}`);
    return {
      file,
      package: packageOf(file),
      tier: tierOf(
        file,
        group.map((instance) => instance.domain),
      ),
      runner: projects.length ? "visual" : "bun",
      projects,
      scenarios: Math.max(...group.map((instance) => instance.scenarios)),
      assertions: Math.max(...group.map((instance) => instance.assertions)),
      blob,
      ...(suite ? { suite } : {}),
      costSeconds: costs.length
        ? Math.round(costs.reduce((sum, value) => sum + value, 0) * 1000) / 1000
        : null,
    };
  });
  const known = new Set(files);
  const tracked = git(
    root,
    ["ls-files", "-z", "--", "packages", "tests", "experiments", "scripts"],
    INVENTORY_GIT,
  )
    .split("\0")
    .filter(Boolean);
  // `scripts/skill-tests/` is the skill tooling's own tier (`bun run test:skills`): deliberately outside product discovery.
  const undiscovered = tracked
    .filter(
      (file) =>
        TEST_LIKE.test(file) &&
        !known.has(file) &&
        !file.includes("/fixtures/") &&
        !file.startsWith("scripts/skill-tests/"),
    )
    .sort();
  return { sha: git(root, ["rev-parse", "HEAD"], INVENTORY_GIT).trim(), rows, undiscovered };
}

/** Rebuilding takes several seconds, so a clean checkout reuses the inventory of its commit. */
export async function cachedInventory(
  root: string,
  cacheDir: string,
  discover?: Discover,
): Promise<Inventory> {
  const clean =
    git(root, ["status", "--porcelain", "--untracked-files=all"], INVENTORY_GIT).trim() === "";
  const path = join(
    cacheDir,
    `inventory-${git(root, ["rev-parse", "HEAD"], INVENTORY_GIT).trim()}.json`,
  );
  if (clean && existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Inventory;
  const inventory = await buildInventory(root, discover);
  if (clean) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(path, JSON.stringify(inventory) + "\n");
  }
  return inventory;
}

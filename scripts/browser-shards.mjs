/** Offline deterministic browser partition; measured costs are weights, never an allowlist. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{ key: string; project: string }} BrowserSpec
 * @typedef {{ seconds: Record<string, number> }} BrowserCosts
 */

export const UNKNOWN_BROWSER_SECONDS = 1;
const DIAGRAM_EXPORT_SUFFIX = "::packages/ui-react/tests/browser/diagrams-export.layout.tsx";
/** @type {(a: string, b: string) => number} */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @type {(spec: BrowserSpec) => boolean} */
const isDiagramExportSpec = (spec) =>
  spec.project.startsWith("diagrams-") && spec.key.endsWith(DIAGRAM_EXPORT_SUFFIX);

/**
 * @param {string} [path]
 * @returns {BrowserCosts}
 */
export function readBrowserCosts(
  path = fileURLToPath(new URL("./browser-shard-costs.json", import.meta.url)),
) {
  const value = /** @type {BrowserCosts} */ (JSON.parse(readFileSync(path, "utf8")));
  if (
    !value.seconds ||
    !Object.keys(value.seconds).length ||
    Object.values(value.seconds).some((cost) => !Number.isFinite(cost) || cost <= 0)
  ) {
    throw new Error("Browser costs must be a nonempty positive finite seconds table");
  }
  return value;
}

/**
 * @param {readonly BrowserSpec[]} specs
 * @param {readonly (readonly BrowserSpec[])[]} shards
 * @returns {void}
 */
export function assertBrowserPartition(specs, shards) {
  const expected = new Set(specs.map((spec) => spec.key));
  const keys = shards.flat().map((spec) => spec.key);
  if (
    !specs.length ||
    expected.size !== specs.length ||
    !shards.length ||
    shards.some((shard) => !shard.length) ||
    keys.length !== specs.length ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => !expected.has(key))
  ) {
    throw new Error("Browser shards must cover every project/file spec exactly once");
  }
}

/**
 * @template {BrowserSpec} T
 * @param {readonly T[]} specs
 * @param {number} count
 * @param {BrowserCosts} costs
 * @returns {T[][]}
 */
export function balanceBrowserSpecs(specs, count, costs) {
  if (!Number.isSafeInteger(count) || count < 1 || specs.length < count)
    throw new Error("Invalid browser shard count");
  if (
    !costs.seconds ||
    !Object.keys(costs.seconds).length ||
    Object.values(costs.seconds).some((cost) => !Number.isFinite(cost) || cost <= 0)
  ) {
    throw new Error("Browser costs must be a nonempty positive finite seconds table");
  }
  const shards = /** @type {T[][]} */ (Array.from({ length: count }, () => []));
  const totals = Array(count).fill(0);
  const projects = /** @type {Map<string, number>[]} */ (
    Array.from({ length: count }, () => new Map())
  );
  const curPeaks = Array(count).fill(0);
  let globalPeak = 0;
  /** @type {(spec: BrowserSpec) => number} */
  const weight = (spec) => costs.seconds[spec.key] ?? UNKNOWN_BROWSER_SECONDS;
  // Co-locate all `diagrams-*::.../diagrams-export.layout.tsx` specs onto one
  // shard when doing so leaves at least one placement unit per shard: both
  // browser engines share a single native Chromium diagram producer container
  // and every other shard skips producer setup entirely (#5181).
  const diagramExportSpecs = specs
    .filter(isDiagramExportSpec)
    .sort((a, b) => compare(a.key, b.key));
  const otherSpecs = specs.filter((spec) => !isDiagramExportSpec(spec));
  const groupDiagramExports = diagramExportSpecs.length > 1 && otherSpecs.length + 1 >= count;
  /** @type {Array<{ items: T[]; totalWeight: number; key: string }>} */
  const units = groupDiagramExports
    ? [
        {
          items: diagramExportSpecs,
          totalWeight: diagramExportSpecs.reduce((sum, spec) => sum + weight(spec), 0),
          key: diagramExportSpecs[0].key,
        },
        ...otherSpecs.map((spec) => ({
          items: [spec],
          totalWeight: weight(spec),
          key: spec.key,
        })),
      ]
    : specs.map((spec) => ({
        items: [spec],
        totalWeight: weight(spec),
        key: spec.key,
      }));
  for (const unit of units.sort((a, b) => b.totalWeight - a.totalWeight || compare(a.key, b.key))) {
    // Each browser project runs one file at a time while distinct projects run
    // concurrently. Avoid raising the global peak project critical path first;
    // when placement stays within the current global peak, balance total runner
    // work so a fractional peak difference in an unrelated project never piles
    // the rest of the suite onto one shard.
    /** @type {(index: number) => { raisedPeak: number; total: number; proj: number; len: number }} */
    const score = (index) => {
      let nextPeak = curPeaks[index];
      let maxProj = 0;
      /** @type {Map<string, number>} */
      const delta = new Map();
      for (const spec of unit.items) {
        const nextProj =
          (projects[index].get(spec.project) ?? 0) + (delta.get(spec.project) ?? 0) + weight(spec);
        delta.set(spec.project, (delta.get(spec.project) ?? 0) + weight(spec));
        if (nextProj > nextPeak) nextPeak = nextProj;
        if (nextProj > maxProj) maxProj = nextProj;
      }
      return {
        raisedPeak: nextPeak > globalPeak ? nextPeak : 0,
        total: totals[index],
        proj: maxProj,
        len: shards[index].length,
      };
    };
    let target = 0;
    let best = score(0);
    for (let i = 1; i < count; i++) {
      const cand = score(i);
      if (
        cand.raisedPeak < best.raisedPeak ||
        (cand.raisedPeak === best.raisedPeak &&
          (cand.total < best.total ||
            (cand.total === best.total &&
              (cand.proj < best.proj || (cand.proj === best.proj && cand.len < best.len)))))
      ) {
        target = i;
        best = cand;
      }
    }
    for (const spec of unit.items) {
      const w = weight(spec);
      shards[target].push(spec);
      totals[target] += w;
      const nextProj = (projects[target].get(spec.project) ?? 0) + w;
      projects[target].set(spec.project, nextProj);
      if (nextProj > curPeaks[target]) curPeaks[target] = nextProj;
      if (curPeaks[target] > globalPeak) globalPeak = curPeaks[target];
    }
  }
  assertBrowserPartition(specs, shards);
  return shards.map((shard) => shard.sort((a, b) => compare(a.key, b.key)));
}

import { runBounded } from "./pool.ts";

export const RASTER_PAIR_COUNT = 10;
export const DEFAULT_RASTER_CONCURRENCY = 4;
export const MAX_RASTER_CONCURRENCY = 4;

export type PaintHistory = "first" | "second";

export function parseRasterConcurrency(raw: string | undefined): number {
  if (!raw) return DEFAULT_RASTER_CONCURRENCY;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid BRAIN_RASTER_CONCURRENCY: ${raw}`);
  const parsed = Number(raw);
  if (parsed < 1 || parsed > MAX_RASTER_CONCURRENCY) {
    throw new Error(
      `BRAIN_RASTER_CONCURRENCY must be between 1 and ${MAX_RASTER_CONCURRENCY}, got ${raw}`,
    );
  }
  return parsed;
}

/** Deterministic unique filename for a pair's prior-paint screenshot (no cross-pair collisions). */
export function priorPaintFilename(pair: number, shot: number): string {
  return `prior-paint-pair-${pair}-${shot}.png`;
}

export interface RasterPairRunnerOptions<TObservation, TComparison> {
  pairCount?: number;
  concurrency?: number;
  runHistory: (input: {
    pair: number;
    history: PaintHistory;
    index: number;
    recordObservation: (observation: TObservation) => Promise<void>;
    nextPriorPaintFile: () => string;
  }) => Promise<void>;
  comparePair: (pair: number) => Promise<TComparison>;
  writeObservations: (observations: TObservation[]) => Promise<void>;
}

/**
 * Execute independent paint-history runs across bounded concurrency while
 * keeping per-pair isolation, comparing each pair as soon as both its first
 * and second histories finish, maintaining deterministic observation ordering,
 * and serializing disk flushes (including on failure so original observations
 * are always retained).
 */
export async function runRasterPairs<TObservation, TComparison>(
  options: RasterPairRunnerOptions<TObservation, TComparison>,
): Promise<{ comparisons: TComparison[]; observations: TObservation[] }> {
  const pairCount = options.pairCount ?? RASTER_PAIR_COUNT;
  const concurrency = options.concurrency ?? DEFAULT_RASTER_CONCURRENCY;
  const observationsByRun: TObservation[][] = Array.from({ length: pairCount * 2 }, () => []);
  const flatten = () => observationsByRun.flat();

  // Serialize observation file flushes so concurrent workers never race writes to paint-observations.json.
  let writeChain: Promise<void> = Promise.resolve();
  let dirty = false;
  const flushObservations = async (): Promise<void> => {
    const next = writeChain.then(async () => {
      await options.writeObservations(flatten());
      dirty = false;
    });
    writeChain = next.catch(() => {});
    return next;
  };

  const completedHistories = Array.from({ length: pairCount }, () => 0);
  const comparisons = new Array<TComparison>(pairCount);
  const runs = Array.from({ length: pairCount * 2 }, (_, index) => ({
    index,
    pair: Math.floor(index / 2),
    history: (index % 2 ? "second" : "first") as PaintHistory,
  }));

  try {
    await runBounded(runs, concurrency, async ({ index, pair, history }) => {
      let priorShot = 0;
      const recordObservation = async (observation: TObservation) => {
        observationsByRun[index]!.push(observation);
        dirty = true;
        await flushObservations();
      };
      const nextPriorPaintFile = () => priorPaintFilename(pair, priorShot++);
      await options.runHistory({
        pair,
        history,
        index,
        recordObservation,
        nextPriorPaintFile,
      });
      completedHistories[pair] = (completedHistories[pair] ?? 0) + 1;
      if (completedHistories[pair] === 2) {
        comparisons[pair] = await options.comparePair(pair);
      }
    });
    if (dirty || observationsByRun.some((list) => list.length > 0)) await flushObservations();
    return { comparisons, observations: flatten() };
  } finally {
    // Always flush any recorded observations so failure diagnostics stay complete.
    if (dirty) await flushObservations().catch(() => {});
    await writeChain.catch(() => {});
  }
}

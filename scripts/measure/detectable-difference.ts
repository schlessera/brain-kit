#!/usr/bin/env bun
/**
 * The smallest difference a paired eval can detect, for a given number of
 * independent items (#918).
 *
 *   bun scripts/measure/detectable-difference.ts 80
 *   bun scripts/measure/detectable-difference.ts 80 --alpha 0.05 --power 0.8
 *
 * Two models answer the same items, so only the items where one is right and
 * the other wrong carry information. The test is the exact two-sided sign
 * test `brain eval --baseline` prints (`signTestP`,
 * `packages/core/src/lib/eval-baseline.ts`). `lost` is the share of items the
 * better model gets wrong and the other right: the churn it has to overcome.
 * The answer is exact arithmetic over those assumptions, not a measurement.
 */

import { signTestP } from "../../packages/core/src/lib/eval-baseline";

export interface TestLevel {
  alpha: number;
  power: number;
}

export const DEFAULT_LEVEL: TestLevel = { alpha: 0.05, power: 0.8 };

/** `C(n, k) p^k (1-p)^(n-k)` for every k, in log space so a large n does not overflow. */
function binomial(n: number, p: number): number[] {
  if (p <= 0) return Array.from({ length: n + 1 }, (_, k) => (k === 0 ? 1 : 0));
  if (p >= 1) return Array.from({ length: n + 1 }, (_, k) => (k === n ? 1 : 0));
  const out: number[] = [];
  let log = n * Math.log1p(-p);
  for (let k = 0; k <= n; k++) {
    out.push(Math.exp(log));
    log += Math.log((n - k) / (k + 1)) + Math.log(p) - Math.log1p(-p);
  }
  return out;
}

/** The chance the sign test finds the better model better, when it gains `gained` and loses `lost` of the items. */
export function detectionPower(n: number, gained: number, lost: number, alpha: number): number {
  const flips = gained + lost;
  if (flips === 0) return 0;
  let power = 0;
  binomial(n, flips).forEach((share, m) => {
    binomial(m, gained / flips).forEach((chance, won) => {
      if (won > m - won && signTestP(m - won, won) < alpha) power += share * chance;
    });
  });
  return power;
}

/**
 * The smallest net difference (gained minus lost, as a share of `n`) detected
 * with the asked power, to a tenth of a point; null when none is.
 */
export function minimumDetectableDifference(
  n: number,
  lost = 0,
  { alpha, power }: TestLevel = DEFAULT_LEVEL,
): number | null {
  for (let tenths = 1; lost + (lost * 1000 + tenths) / 1000 <= 1; tenths++) {
    if (detectionPower(n, lost + tenths / 1000, lost, alpha) >= power) return tenths / 1000;
  }
  return null;
}

/** The fewest one-sided flips the test calls a difference. */
export function fewestFlips(alpha = DEFAULT_LEVEL.alpha): number {
  let flips = 1;
  while (signTestP(0, flips) >= alpha) flips++;
  return flips;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = (name: string, fallback: number) => {
    const at = args.indexOf(name);
    return at === -1 ? fallback : Number(args.splice(at, 2)[1]);
  };
  const level = {
    alpha: option("--alpha", DEFAULT_LEVEL.alpha),
    power: option("--power", DEFAULT_LEVEL.power),
  };
  const n = Number(args[0]);
  const share = (x: number) => x > 0 && x < 1;
  if (!Number.isInteger(n) || n < 1 || n > 1000 || !share(level.alpha) || !share(level.power)) {
    console.error("usage: detectable-difference.ts <items, 1-1000> [--alpha 0.05] [--power 0.8]");
    process.exit(2);
  }
  console.log(`${n} independent items, alpha ${level.alpha} two-sided, power ${level.power}`);
  console.log(`fewest one-sided flips: ${fewestFlips(level.alpha)}`);
  for (const lost of [0, 0.025, 0.05, 0.1]) {
    const least = minimumDetectableDifference(n, lost, level);
    const shown = least === null ? "none" : `${(least * 100).toFixed(1)} points`;
    console.log(`lost ${(lost * 100).toFixed(1)}%: ${shown}`);
  }
}

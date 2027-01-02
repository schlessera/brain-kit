import { describe, expect, test } from "bun:test";

import {
  detectionPower,
  fewestFlips,
  minimumDetectableDifference,
} from "../measure/detectable-difference";

describe("the smallest detectable difference", () => {
  test("six one-sided flips are the fewest the test accepts at 0.05", () => {
    expect(fewestFlips()).toBe(6);
    expect(fewestFlips(0.01)).toBe(8);
  });

  test("power is the binomial tail when nothing is lost", () => {
    // Six items that all flip are always detected; five never are.
    expect(detectionPower(6, 1, 0, 0.05)).toBeCloseTo(1, 12);
    expect(detectionPower(5, 1, 0, 0.05)).toBe(0);
    // All six must flip, each with chance one half.
    expect(detectionPower(6, 0.5, 0, 0.05)).toBeCloseTo(1 / 64, 12);
  });

  test("with churn, power sums over the flips in both directions", () => {
    // Six items, detected only by six gains and no loss.
    expect(detectionPower(6, 0.5, 0.25, 0.05)).toBeCloseTo(0.5 ** 6, 12);
  });

  test("a set too small to reach six flips detects nothing", () => {
    expect(minimumDetectableDifference(5)).toBeNull();
  });

  test("more items detect less, more churn detects more", () => {
    const at = (n: number, lost = 0) => minimumDetectableDifference(n, lost)!;
    expect(at(160)).toBeLessThan(at(80));
    expect(at(80, 0.05)).toBeGreaterThan(at(80));
  });

  // docs/evaluating-search.md states these for its 80 held-out queries.
  test("the figures the retrieval set documents", () => {
    expect(minimumDetectableDifference(80)).toBe(0.098);
    expect(minimumDetectableDifference(80, 0.025)).toBe(0.138);
    expect(minimumDetectableDifference(80, 0.05)).toBe(0.165);
  });
});

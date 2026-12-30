import { describe, expect, test } from "bun:test";
import { formatSalaryRange } from "../src/review";
import { parseSalaryRange } from "../src/salary";

describe("parseSalaryRange", () => {
  test("annual range parses normally", () => {
    const p = parseSalaryRange("$120,000 - $150,000");
    expect(p.min).toBe(120_000);
    expect(p.max).toBe(150_000);
    expect(p.annualizedFromHourly).toBe(false);
  });

  test("hourly range with decimals is annualized and does not split on the dot", () => {
    // Annualization uses the documented 2,080 hours/year, pinned independently
    // of the implementation constant. The old parser turned "$60.50 - $75 per hour" into min 60, max 50
    const p = parseSalaryRange("$60.50 - $75 per hour");
    expect(p.min).toBe(125_840);
    expect(p.max).toBe(156_000);
    expect(p.annualizedFromHourly).toBe(true);
  });

  test("'/hr' marker is detected", () => {
    const p = parseSalaryRange("$40 - $55/hr");
    expect(p.min).toBe(83_200);
    expect(p.max).toBe(114_400);
    expect(p.annualizedFromHourly).toBe(true);
  });

  test("'hourly' marker is detected", () => {
    const p = parseSalaryRange("USD 30 - 45 hourly");
    expect(p.min).toBe(62_400);
    expect(p.annualizedFromHourly).toBe(true);
  });

  const suffixed: Array<[string, string, number | undefined, number | undefined]> = [
    ["thousands, as BuiltIn writes them", "187K-278K Annually", 187_000, 278_000],
    ["thousands with an en dash, as NoDesk writes them", "$40K – $55K", 40_000, 55_000],
    ["thousands named once", "$40 - 55k", 40_000, 55_000],
    ["thousands beside a full figure", "$90,000 - $110K", 90_000, 110_000],
    ["an hour, as SimplyHired writes it", "$60.50 - $75.00 an hour", 125_840, 156_000],
    ["a unit after each figure", "$40/hr - $55/hr", 83_200, 114_400],
    ["monthly pay is not an annual range", "$5,000 - $7,000 a month", undefined, undefined],
    ["weekly pay is not an annual range", "$900 - $1,200 per week", undefined, undefined],
    ["two figures that are not a range", "$100,000, 401k", undefined, undefined],
  ];
  test.each(suffixed)("%s", (_, raw, min, max) => {
    const range = parseSalaryRange(raw);
    expect([range.min, range.max]).toEqual([min, max]);
  });

  test("single figure yields no range", () => {
    const p = parseSalaryRange("$150,000+");
    expect(p.min).toBeUndefined();
    expect(p.max).toBeUndefined();
  });

  test("no numbers yields no range", () => {
    const p = parseSalaryRange("Competitive");
    expect(p.min).toBeUndefined();
    expect(p.max).toBeUndefined();
    expect(p.annualizedFromHourly).toBe(false);
  });
});

describe("formatSalaryRange", () => {
  const cases: Array<[string, number | null, number | null, boolean, string]> = [
    ["both bounds", 12_000_000, 15_000_000, false, "€120,000 - €150,000"],
    ["missing minimum", null, 15_000_000, false, "? - €150,000"],
    ["missing maximum", 12_000_000, null, false, "€120,000 - ?"],
    ["suffix on", 12_000_000, 15_000_000, true, "€120,000 - €150,000 (EUR, annual)"],
    ["suffix on, missing maximum", 12_000_000, null, true, "€120,000 - ? (EUR, annual)"],
  ];
  for (const [name, min, max, suffix, expected] of cases) {
    test(name, () =>
      expect(formatSalaryRange({ salary_min: min, salary_max: max }, { suffix })).toBe(expected),
    );
  }
});

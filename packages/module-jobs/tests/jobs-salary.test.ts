import { describe, expect, test } from "bun:test";
import { formatSalaryRange } from "../src/review";
import { parseSalaryRange, salaryFields } from "../src/salary";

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
    ["a labelled range", "Estimated: $115,000 - $180,000 a year", 115_000, 180_000],
    ["a labelled hourly rate", "Hourly rate: $50 - $60", 104_000, 124_800],
    ["a range before a bonus", "$120,000 - $150,000 plus 10-15% bonus", 120_000, 150_000],
    ["an hourly range before its hours", "$50 - $60/hr, 40 hours per week", 104_000, 124_800],
    [
      "an annual range before hourly work",
      "$90,000 - $110,000 a year, not hourly",
      90_000,
      110_000,
    ],
    ["bare hourly figures", "50-60 Hourly", 104_000, 124_800],
    ["a dollar code before each figure", "USD $90,000 - USD $110,000", 90_000, 110_000],
    ["a dollar code after the range", "US$90,000 - US$110,000 USD", 90_000, 110_000],
  ];
  test.each(suffixed)("%s", (_, raw, min, max) => {
    const range = parseSalaryRange(raw);
    expect([range.min, range.max]).toEqual([min, max]);
  });

  // Two figures and a dash, and neither pair is the pay.
  const unrelated = [
    "$150,000 plus 10-15% bonus",
    "$50/hr, 6-12 months",
    "$150,000, 10-15% bonus",
    "10-15% bonus on $150,000",
    "6-12 months at $50/hr",
    "6-12",
    "$150,000 plus $10,000 - $15,000 bonus",
    "$5,000 - $10,000 signing bonus",
    "Bonus: $5,000 - $10,000",
    "$10 - $15 million raised",
    "$10-15M ARR",
    "$150,000 - 10% bonus",
    "$50/hr - 6 months",
    "$50/hr - 6-month contract",
    "$100,000 - 401k",
    "$100,000 - 401(k) match",
    "$120,000 - $90,000",
    "$120,000 - $150,000 plus hourly overtime",
  ];
  test.each(unrelated)("not a pay range: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({ annualizedFromHourly: false });
  });

  // The words that say what the figures are can sit behind any punctuation.
  const labels = [
    "signing bonus",
    "referral fee",
    "relocation stipend",
    "per shift",
    "per diem",
    "OTE",
  ];
  const marks = [
    ["(", ")"],
    [", ", ""],
    [" - ", ""],
    [" – ", ""],
    [" | ", ""],
    [" • ", ""],
    ["; ", ""],
    [". ", ""],
    [" salary (", ")"],
  ];
  const marked = labels.flatMap((label) =>
    marks.map(([open, close]) => `$5,000 - $10,000${open}${label}${close}`),
  );
  const labelled = [
    ...marked,
    "$5,000 - $10,000 a year (signing bonus)",
    "$5,000 - $10,000, annual bonus",
    "$5,000 - $10,000 (one-time)",
    "$5,000 - $10,000 based on referrals",
    "$5,000 - $10,000 - $15,000",
    "$500 - $600 (biweekly)",
    "$500 - $600 + tips per shift",
    "$500 - $600 (contract)",
  ];
  test.each(labelled)("labelled as something else: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({ annualizedFromHourly: false });
  });

  const conflicting = [
    "$50/hr - $100/year",
    "$50/year - $100/hr",
    "$50/day - $100/hour",
    "$50/hour - $100/day",
    "$90,000/year - $10,000/month",
    "$50 - $60 an hour (annually)",
    "$90,000 - $110,000 a year (hourly)",
    "Annual salary: $50 - $60 an hour",
    "Hourly rate: $90,000 - $110,000 a year",
    "$50/hr - $100K",
    "$50/hr - $100,000",
  ];
  test.each(conflicting)("periods that disagree: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({ annualizedFromHourly: false });
  });

  const yearly = [
    "$110,000 - $120,000 plus signing bonus",
    "$110,000 - $120,000 + signing bonus",
    "$110,000 - $120,000 (plus signing bonus)",
    "$110,000 - $120,000, and a signing bonus",
    "$110,000 - $120,000 (excluding bonus)",
    "$110,000 - $120,000, 10% bonus",
    "$110,000 - $120,000 (10-15% annual bonus)",
    "$110,000 - $120,000, $5,000 signing bonus",
    "$110,000 - $120,000 plus quarterly bonus",
    "$110,000 - $120,000 plus per diem",
    "$110,000 - $120,000+",
    "$110,000 - $120,000.",
    "$110,000 - $120,000 (USD)",
    "$110,000 - $120,000 (annual)",
    "$110,000 - $120,000, per year",
    "$110,000 - $120,000 base salary, DOE",
    "$110,000 - $120,000 - Depends on Experience",
    "$110,000 - $120,000 (depending on experience and location)",
    "$110,000 - $120,000 (commensurate with experience)",
    "$110,000 - $120,000 | Full-time | Remote",
    "$110,000 - $120,000 a year, 40 hours per week",
    "$110,000/year - $120,000/yr",
    "Annual base salary: $110,000 - $120,000 a year",
    "$110k - $120k p.a.",
  ];
  test.each(yearly)("still the pay: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({
      min: 110_000,
      max: 120_000,
      annualizedFromHourly: false,
    });
  });

  const byTheHour = [
    "$50 - $60/hr (W2)",
    "$50 - $60 per hour - Contract",
    "$50 - $60 an hour, 6-12 months",
    "$50 - $60/hr (6-month contract)",
    "$50/hr - $60",
    "$50/hour - $60 per hour (hourly)",
    "Hourly rate: $50/hr - $60/hr plus signing bonus",
  ];
  test.each(byTheHour)("still the hourly pay: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({
      min: 104_000,
      max: 124_800,
      annualizedFromHourly: true,
    });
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

describe("salaryFields", () => {
  const foreign = [
    "CAD $100,000.00 - $120,000.00 per year",
    "CA$100,000 - CA$120,000",
    "C$100,000 - C$120,000",
    "$100,000 - $120,000 CAD",
    "$100,000 - $120,000 (AUD)",
    "$100K - $120K, NZD",
    "187K-278K CAD Annually",
    "€100,000 - €120,000",
    "EUR 100,000 - 120,000",
  ];
  test.each(foreign)("another currency is not stored as dollars: %s", (raw) => {
    expect(salaryFields(raw)).toEqual({});
  });

  test.each(["$100,000 - $120,000", "USD 100,000 - 120,000", "US$100,000 - US$120,000"])(
    "dollars are: %s",
    (raw) => {
      expect(salaryFields(raw)).toEqual({
        salary_raw: raw,
        salary_min: 100_000,
        salary_max: 120_000,
        salary_currency: "USD",
      });
    },
  );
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

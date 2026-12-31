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

  // The parser reads the figures, and the caller knows the currency.
  const foreign: Array<[string, number, number]> = [
    ["EUR 75 - 90 per hour", 156_000, 187_200],
    ["eur 75 - 90 per hour", 156_000, 187_200],
    ["GBP 75 - 90 per hour", 156_000, 187_200],
    ["€75–€90/hour", 156_000, 187_200],
    ["75€ - 90€ an hour", 156_000, 187_200],
    ["75 EUR - 90 EUR per hour", 156_000, 187_200],
    ["75 - 90 EUR per hour", 156_000, 187_200],
    ["€75 - 90 EUR per hour", 156_000, 187_200],
    ["Hourly rate: £75 - £90", 156_000, 187_200],
    ["EUR 75/hr - EUR 90/hr plus bonus", 156_000, 187_200],
    ["CAD $75 - $90 per hour", 156_000, 187_200],
    ["$75 - $90 CAD per hour", 156_000, 187_200],
    ["C$75 - C$90 per hour", 156_000, 187_200],
    ["KRW 15,000 - 20,000 per hour", 31_200_000, 41_600_000],
    ["JPY 1,500 - 2,000 per hour", 3_120_000, 4_160_000],
    ["EUR 75.50 - 90.50 per hour", 157_040, 188_240],
    ["EUR 75.5 - 90.5 per hour", 157_040, 188_240],
    ["EUR75 - EUR90 per hour", 156_000, 187_200],
    ["eur75 - 90 per hour", 156_000, 187_200],
    ["75EUR - 90EUR per hour", 156_000, 187_200],
    ["CAD75-CAD90/hr", 156_000, 187_200],
  ];
  test.each(foreign)("hourly pay in another currency: %s", (raw, min, max) => {
    expect(parseSalaryRange(raw)).toEqual({ min, max, annualizedFromHourly: true });
  });

  test.each(["EUR 75,000 - 90,000", "€75K - €90K a year", "£75,000 - £90,000 (DOE)"])(
    "annual pay in another currency: %s",
    (raw) => {
      expect(parseSalaryRange(raw)).toEqual({
        min: 75_000,
        max: 90_000,
        annualizedFromHourly: false,
      });
    },
  );

  const grouped: Array<[string, number, number]> = [
    ["EUR 75,000.50 - 90,000.50", 75_000.5, 90_000.5],
    ["EUR 1,250,000 - 1,500,000", 1_250_000, 1_500_000],
    ["EUR 75000 - 90000", 75_000, 90_000],
    ["₹12,00,000 - ₹15,00,000 a year", 1_200_000, 1_500_000],
    ["INR 1,200,000 - 1,500,000", 1_200_000, 1_500_000],
  ];
  test.each(grouped)("grouped digits in another currency: %s", (raw, min, max) => {
    expect(parseSalaryRange(raw)).toEqual({ min, max, annualizedFromHourly: false });
  });

  // Each of these read the comma as grouping, whatever stood after it.
  const separators = [
    "EUR 75,50 - 90,50 per hour",
    "€75,50 – €90,50/hour",
    "EUR 12,34 - 56,78 per hour",
    "EUR 75,5 - 90,5 per hour",
    "75,50 EUR - 90,50 EUR per hour",
    "75,50€ - 90,50€ per hour",
    "EUR75,50 - EUR90,50 per hour",
    "$75,50 - $90,50 CAD per hour",
    "EUR 75 - 90,50 per hour",
    "EUR 75,50 - 9,000 per hour",
    "EUR 7,5K - 9,5K",
    "EUR 75, - 90, per hour",
    "EUR 75,,000 - 90,,000",
    "EUR 75,0000 - 90,0000",
    "EUR 7500,000 - 9000,000",
    "EUR 0,750 - 0,900 per hour",
    "EUR 75.5000 - 90.5000 per hour",
    "EUR 75.000,50 - 90.000,50",
    "EUR 75 000 - 90 000",
    "EUR 12,00,000 - 15,00,000",
    "₹75,50 - ₹90,50 per hour",
  ];
  test.each(separators)("a separator that can be a decimal mark gives no range: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({ annualizedFromHourly: false });
    expect(salaryFields(raw)).toEqual({});
  });

  const refused = [
    "EUR 75 - 90 EUR50 per hour",
    "EURX75 - EURX90 per hour",
    "EUR 75 - $90 per hour",
    "$75 - €90 per hour",
    "$75 - 90 EUR per hour",
    "EUR 75 - GBP 90 per hour",
    "€75 - £90 per hour",
    "CAD 75 - AUD 90 per hour",
    "USD 75 - CAD 90 per hour",
    "EUR 75 - 90 USD per hour",
    "EUR 75,000 - 90,000 (USD)",
    "75.000 - 90.000 EUR",
    "EUR 75 - 90 per day",
    "EUR 75 - 90 per shift",
    "EUR 75/hour - 90/year",
    "EUR 5,000 - 10,000 (signing bonus)",
    "EUR 50/hr - EUR 100K",
    "KRW 15/hr - KRW 20,000",
    "EUR 150,000 plus 10-15% bonus",
    "XYZ 75 - 90 per hour",
  ];
  test.each(refused)("still refused in another currency: %s", (raw) => {
    expect(parseSalaryRange(raw)).toEqual({ annualizedFromHourly: false });
  });

  test("a dollar code after two bare numbers is still not enough to make them pay", () => {
    expect(parseSalaryRange("75 - 90 USD")).toEqual({ annualizedFromHourly: false });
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
    "EUR 75 - 90 per hour",
    "€75–€90/hour",
    "EUR75 - EUR90 per hour",
    "$75CAD - $90CAD per hour",
    "75 - 90 Euros per hour",
    "278KCAD - 300KCAD",
    "EUR 75 - $90 per hour",
  ].flatMap((raw) => [raw, raw.toLowerCase()]);
  test.each(foreign)("another currency is not stored as dollars: %s", (raw) => {
    expect(salaryFields(raw)).toEqual({});
  });

  // Every code the guard has ever named, written out so that losing one fails.
  const codes =
    "EUR GBP CHF PLN CZK SEK NOK DKK CAD CDN AUD NZD SGD HKD TWD MXN ARS CLP COP INR JPY CNY KRW BRL ZAR ILS";
  test.each(codes.split(" "))("%s is not stored as dollars, whatever it touches", (code) => {
    const touching = [
      `$100,000 - $120,000 plus bonus${code}`,
      `$75 - $90/hr${code}`,
      `$100,000 - $120,000 a year${code}`,
      `$100,000 - $120,000${code}`,
      `$100K - $120K${code}`,
      `$100,000 - $120,000 ${code}plus bonus`,
      `$100,000 - $120,000 plus bonus${code}per year`,
      `Salary${code} $100,000 - $120,000`,
      `${code}$100,000 - ${code}$120,000`,
      `$100,000 - $120,000 plus bonus_${code}_`,
      `$100,000 - $120,000 plus bonus, ${code.toLowerCase()}`,
      `$100,000 - $120,000${code.toLowerCase()}`,
    ];
    expect(touching.filter((raw) => salaryFields(raw).salary_currency)).toEqual([]);
  });

  test.each([
    "$100,000 - $120,000 plus a$5,000 bonus",
    "$100,000 - $120,000 plus a $5,000 bonus",
    "$100,000 - $120,000 plus up to$5,000 bonus",
    "$100,000 - $120,000 plus copay, a decade of scads and parsers",
    "$100,000 - $120,000 plus bonus at an Academy",
    "$100,000 - $120,000 plus bonus after 2 years",
  ])("ordinary words are not a currency: %s", (raw) => {
    expect(salaryFields(raw)).toEqual({
      salary_raw: raw,
      salary_min: 100_000,
      salary_max: 120_000,
      salary_currency: "USD",
    });
  });

  test.each([
    "a$75 - a$90 per hour",
    "Salary: a$75 to a$90",
    "$75 to a$90 per hour",
    "A$75 - A$90",
    "plus A$5,000",
  ])("Australian dollars are not an article: %s", (raw) => {
    expect(salaryFields(raw)).toEqual({});
  });

  test("a word that touches the dollar sign is not a currency", () => {
    expect(salaryFields("$75 to$90 per hour")).toMatchObject({
      salary_min: 156_000,
      salary_max: 187_200,
      salary_currency: "USD",
    });
    expect(salaryFields("MX$75 - MX$90 per hour")).toEqual({});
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

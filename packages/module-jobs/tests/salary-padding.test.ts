/**
 * Pay padded with whitespace, or followed by a long text, is read as fast as
 * other pay, and the same way.
 *
 * A pattern that can share a gap between several `\s*`, or that looks back from
 * every letter, needs minutes or hours for the lengths used here, and nothing in
 * the process can stop it. So a child reads them, and a watchdog ends the
 * child. Read properly, they take milliseconds.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { watchdogMs } from "../../../scripts/test-deadlines";
import { parseSalaryRange, salaryFields } from "../src/salary";

const src = join(import.meta.dir, "../src");

/** `_` marks each gap. The bounds are those of the text with single spaces. */
const READ: Array<[string, number, number]> = [
  ["_$75_-_$90_per_hour_", 156_000, 187_200],
  ["Hourly rate:_$75_/_hr_to_$90_/_hr_,_DOE_", 156_000, 187_200],
  ["USD_$75,000_-_USD_$90,000_a_year_(_base_salary_)_", 75_000, 90_000],
  ["$75_k_-_$90_k_plus_10_-_15_%_bonus", 75_000, 90_000],
  ["$50_-_$60_/_hr,_40_hours_per_week_", 104_000, 124_800],
  ["EUR_75_-_90_EUR_per_hour_", 156_000, 187_200],
  ["CAD_$75_-_$90_CAD_per_hour_", 156_000, 187_200],
];
const REFUSED = [
  "$75_-_$90_x",
  "$75_-_$90_per_shift",
  "$75_-_$90_(_signing_bonus_)",
  "$75_-_x",
  "$75_",
  "$75_x",
  "$75_per_hour_x",
  "$150,000_plus_10_-_15_%_bonus",
  "USD_x",
  "Salary:_x",
  "_x",
  "EUR_75_-_$90_per_hour",
  "EUR_75,50_-_90,50_per_hour_",
  "CAD_75_-_90_x",
];
const GAPS = [" ", "\n\t \u00a0"];

/** The lines `script` prints until it ends, or until the watchdog stops it. */
async function linesOf(script: string): Promise<string[]> {
  const child = Bun.spawn([process.execPath, "--eval", script], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const watchdog = setTimeout(() => child.kill("SIGKILL"), watchdogMs(10_000));
  try {
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return [...out.trim().split("\n"), `exit ${code}`];
  } finally {
    clearTimeout(watchdog);
  }
}

test("a gap of any length and kind is read as a space is", () => {
  for (const gap of [" ", "  ", "   ", "\u00a0", "\t\n", "\n      \n"]) {
    for (const [text, min, max] of READ) {
      expect([text, parseSalaryRange(text.replaceAll("_", gap))]).toEqual([
        text,
        { min, max, annualizedFromHourly: min > 100_000 },
      ]);
    }
    for (const text of REFUSED) {
      expect([text, parseSalaryRange(text.replaceAll("_", gap))]).toEqual([
        text,
        { annualizedFromHourly: false },
      ]);
    }
  }
});

test("shortening a gap does not turn other text into known wording", () => {
  expect(parseSalaryRange("$75 - $90 per hour, full time").min).toBe(156_000);
  for (const gap of ["  ", "   ", "          "]) {
    expect(parseSalaryRange(`$75 - $90 per hour, full${gap}time`)).toEqual({
      annualizedFromHourly: false,
    });
  }
});

test("the stored text keeps its own spacing", () => {
  const raw = "$75 \n\t   -      $90\u00a0\u00a0\u00a0per hour";
  expect(salaryFields(raw)).toEqual({
    salary_raw: `${raw} [annualized from hourly]`,
    salary_min: 156_000,
    salary_max: 187_200,
    salary_currency: "USD",
  });
  const refused = "$75   -      $90     x";
  expect(salaryFields(refused).salary_raw).toBe(refused);
});

test("the parser does not stall on gaps of 20,000 characters", async () => {
  const texts = [...REFUSED, ...READ.map(([text]) => text)];
  const lines = await linesOf(`
    import { parseSalaryRange, salaryFields } from ${JSON.stringify(join(src, "salary.ts"))};
    for (const gap of ${JSON.stringify(GAPS)})
      for (const text of ${JSON.stringify(texts)}) {
        const raw = text.replaceAll("_", gap.repeat(20_000 / gap.length));
        const { min, max } = parseSalaryRange(raw);
        salaryFields(raw);
        console.log(text, min, max);
      }`);

  const want = [
    ...REFUSED.map((text) => `${text} undefined undefined`),
    ...READ.map((row) => row.join(" ")),
  ];
  expect(lines).toEqual([...want, ...want, "exit 0"]);
});

test("the currency guard does not stall on an unbroken text of a million characters", async () => {
  // `~` marks the long text. Each ends in the currency label that is stored.
  const texts = [
    ["$75,000 - $90,000 plus ~", "USD"],
    ["$75,000 - $90,000 plus ~ a$5,000 bonus", "USD"],
    ["$75,000 - $90,000 plus ~CAD", "undefined"],
    ["$75,000 - $90,000 plus ~ cad", "undefined"],
    ["$75,000 - $90,000 plus ~ to a$5,000", "undefined"],
  ];
  const units = ["x", "a", "an", "cad"];
  const lines = await linesOf(`
    import { salaryFields } from ${JSON.stringify(join(src, "salary.ts"))};
    for (const unit of ${JSON.stringify(units)})
      for (const [text] of ${JSON.stringify(texts)}) {
        const raw = text.replace("~", () => unit.repeat(1_000_000 / unit.length));
        console.log(unit, text, salaryFields(raw).salary_currency);
      }`);

  expect(lines).toEqual([
    ...units.flatMap((unit) => texts.map((row) => [unit, ...row].join(" "))),
    "exit 0",
  ]);
});

test("simplyhired: cards padded to their full size do not stall it", async () => {
  // No salary chip, so each card is searched for the first text with a range.
  const lines = await linesOf(`
    import { SimplyHiredAdapter } from ${JSON.stringify(join(src, "adapters/simplyhired.ts"))};
    const gap = " ".repeat(3_000);
    const cards = Array.from({ length: 200 }, (_, i) =>
      '<h2><a href="/job/a' + i + '">Signal Fire Operator</a></h2><p>$75' + gap + "x</p>");
    const jobs = new SimplyHiredAdapter()["parseListings"](cards.join(""));
    console.log(jobs.length, jobs.filter((job) => job.salary_raw).length);`);

  expect(lines).toEqual(["200 0", "exit 0"]);
});

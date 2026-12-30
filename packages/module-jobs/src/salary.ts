/**
 * Salary parsing and currency normalization, shared by every adapter.
 *
 * Handles decimals ("$60.50" must not split into 60 and 50) and hourly rates:
 * hourly figures are annualized (x 2080 hours/year) so they stay comparable
 * to the annual compensation benchmark. `salaryFields` appends the
 * ANNUALIZED_MARKER to salary_raw when it does, so the derivation is visible in
 * review output.
 */
import type { RawJob } from "./types.js";

export const HOURS_PER_YEAR = 2080;
export const ANNUALIZED_MARKER = "[annualized from hourly]";

const HOUR = String.raw`(?:(?<![a-z])(?:per|an?)|\/)\s*(?:hour|hr)\b\.?|\bhourly\b`;
const YEAR = String.raw`(?:(?<![a-z])(?:per|an?)|\/)\s*(?:year|yr|annum)\b\.?|\b(?:annually|annual|yearly)\b|p\.a\.`;
const OTHER = String.raw`(?:(?<![a-z])(?:per|an?)|\/)\s*(?:day|week|wk|month|mo)\b\.?|\b(?:daily|weekly|monthly)\b`;
const HOURLY_RE = new RegExp(HOUR, "i");
const OTHER_PERIOD_RE = new RegExp(OTHER, "i");

/** Amounts of another currency: `CA$`, `€`, or a code beside a bare dollar sign. */
const OTHER_CURRENCY_RE =
  /\b(?!USD?\$)[A-Z]{1,3}\$|[€£¥₹₩₽₺₪₫₱฿]|(?<![A-Z])(?:EUR|GBP|CHF|PLN|CZK|SEK|NOK|DKK|CAD|CDN|AUD|NZD|SGD|HKD|TWD|MXN|ARS|CLP|COP|INR|JPY|CNY|KRW|BRL|ZAR|ILS)(?![A-Z])/;

/**
 * Fallback conversion rates to EUR, used only to make salaries in different
 * currencies roughly comparable when filtering.
 *
 * These are STALE BY CONSTRUCTION — a published package cannot ship live
 * exchange rates, and these were last true at some point before release. They
 * are the last resort: `rates` in the module config overrides any of them, so
 * a user who cares about accuracy sets their own without waiting for a
 * release. Nothing here should ever be treated as a financial figure.
 */
const FALLBACK_EUR_RATES: Record<string, number> = {
  EUR: 1,
  USD: 0.92,
  GBP: 1.16,
  CHF: 1.04,
  PLN: 0.23,
  CZK: 0.041,
  SEK: 0.088,
  NOK: 0.086,
  DKK: 0.134,
  CAD: 0.67,
  AUD: 0.6,
  INR: 0.011,
  JPY: 0.0061,
  CNY: 0.13,
  KRW: 0.00067,
  BRL: 0.16,
};

/**
 * Effective rate table: the fallbacks, with any configured rate replacing the
 * shipped one. Currency codes are upper-cased so config may use either case.
 */
export function eurRates(overrides?: Record<string, number>): Record<string, number> {
  if (!overrides) return FALLBACK_EUR_RATES;
  const rates = { ...FALLBACK_EUR_RATES };
  for (const [code, rate] of Object.entries(overrides)) {
    if (Number.isFinite(rate) && rate > 0) rates[code.toUpperCase()] = rate;
  }
  return rates;
}

interface ParsedSalaryRange {
  min?: number;
  max?: number;
  /** True when the raw string was an hourly rate annualized via HOURS_PER_YEAR. */
  annualizedFromHourly: boolean;
}

const FIGURE = String.raw`(\d[\d,]*(?:\.\d+)?)(?![.,]?\d)\s*(k\b)?`;
const DOLLARS = String.raw`((?:USD\s*\$?|US\$|\$)\s*)?`;
const PERIOD = String.raw`((?:${HOUR}|${YEAR}|${OTHER})?)`;
const LABEL = String.raw`((?:(?:estimated|annual|hourly|base|target|salary|pay|compensation|wage|rate|range)[\s:]+)*)`;
/** What may follow a pay range. Any other word makes the figures something else. */
const END = String.raw`(?=\s*(?:$|[.,;|()+&•·]|[-–—]\s|(?:plus|and|or|doe|depending|based|base|salary|pay|compensation|range)\b))`;

/**
 * "$40K – $55K", "187K-278K Annually", "$60.50 - $75", "$40/hr to $55/hr".
 *
 * The range has to open the text, and only pay wording may touch it. So a
 * percentage, a length of contract or a bonus is not read as the pay, and
 * neither is the "401k" after a single figure.
 */
const RANGE_RE = new RegExp(
  String.raw`^\s*${LABEL}${DOLLARS}${FIGURE}\s*${PERIOD}\s*(?:[-–—]|to\b)\s*` +
    String.raw`${DOLLARS}(?!401\s*\(?k)${FIGURE}\s*(?:USD\b\s*)?${PERIOD}${END}`,
  "i",
);

/**
 * Extract a min/max annual salary range from a raw salary string.
 *
 * Returns no values unless the text opens with two figures written as a pay
 * range: a single figure is ambiguous (min, max or a midpoint), and two
 * unrelated ones are not a salary. A daily, weekly or monthly range returns
 * none either, because the bounds are read as annual and nothing says how many
 * units are worked. The same goes for a period that is not the range's own.
 */
export function parseSalaryRange(raw: string): ParsedSalaryRange {
  const none = { annualizedFromHourly: false };
  const range = RANGE_RE.exec(raw);
  if (!range) return none;
  const [, label, dollars, low, lowK, lowPeriod, highDollars, high, highK, highPeriod] = range;

  const period = highPeriod || lowPeriod || (HOURLY_RE.test(label) ? label : "");
  // Two bare numbers with nothing that says money are not pay.
  if (!dollars && !highDollars && !lowK && !highK && !period) return none;
  if (OTHER_PERIOD_RE.test(period)) return none;
  if (!period && (HOURLY_RE.test(raw) || OTHER_PERIOD_RE.test(raw))) return none;

  let min = parseFloat(low.replace(/,/g, ""));
  let max = parseFloat(high.replace(/,/g, ""));
  // "$40 - 55K" names the thousands once, for both figures.
  if (lowK || (highK && min < 1000)) min *= 1000;
  if (highK) max *= 1000;
  if (max < min) return none;

  const hourly = HOURLY_RE.test(period);
  if (hourly) {
    min *= HOURS_PER_YEAR;
    max *= HOURS_PER_YEAR;
  }

  return { min, max, annualizedFromHourly: hourly };
}

/**
 * The salary fields of a job whose board shows its pay as text, in dollars.
 *
 * Text that names another currency gives no fields: stored, it would be
 * labelled USD, converted at the USD rate and scored.
 */
export function salaryFields(
  raw: string | undefined,
): Pick<RawJob, "salary_raw" | "salary_min" | "salary_max" | "salary_currency"> {
  if (!raw || OTHER_CURRENCY_RE.test(raw)) return {};
  const { min, max, annualizedFromHourly } = parseSalaryRange(raw);
  return {
    salary_raw: annualizedFromHourly ? `${raw} ${ANNUALIZED_MARKER}` : raw,
    salary_min: min,
    salary_max: max,
    salary_currency: "USD",
  };
}

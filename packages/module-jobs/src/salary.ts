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
const YEARLY_RE = new RegExp(YEAR, "i");
const OTHER_PERIOD_RE = new RegExp(OTHER, "i");
/** Pay for a piece of work, which says even less about a year. */
const PIECE_RE =
  /(?:\bper|\/)\s*(?:shift|visit|session|night|project|assignment|mile|unit|piece)\b/i;

/** The currencies other than the US dollar that a salary is read in. */
const DOLLAR_CODES = "CAD|CDN|AUD|NZD|SGD|HKD|TWD|MXN|ARS|CLP|COP";
const FOREIGN_CODES = `${DOLLAR_CODES}|EUR|GBP|CHF|PLN|CZK|SEK|NOK|DKK|INR|JPY|CNY|KRW|BRL|ZAR|ILS`;
const FOREIGN_SYMBOLS = "[€£¥₹₩₽₺₪₫₱฿]";
const FOREIGN_DOLLARS = String.raw`(?:CA|C|AU|A|NZ|HK|SG|S)\$`;
/** Where an hour can be paid in the tens of thousands. */
const SMALL_UNIT_RE = /^(?:ARS|CLP|COP|INR|JPY|KRW|[¥₹₩₫])$/;

/**
 * Amounts of another currency: `CA$`, `€`, or a code in capitals. Capitals stand
 * out from a lower-case word they touch, as in `a yearCAD`, which is how a page's
 * text joins two elements.
 */
const OTHER_CURRENCY_RE = new RegExp(
  String.raw`\b(?!USD?\$)[A-Z]{1,3}\$|${FOREIGN_SYMBOLS}|(?<![A-Z])(?:${FOREIGN_CODES})(?![A-Z])`,
);

/**
 * The same in any case, where only a whole word is a currency: `cad` is in
 * `decade`, and `$75 to$90` is in dollars. A code may touch the amount before it,
 * as in `278kcad`. An `a$` after a word is an article (`plus a$5,000 bonus`),
 * unless the word is the `to` of a range. The look back for that word follows
 * the `a$`, because before it every letter of a long text would start one.
 */
const ANY_CASE_CURRENCY_RE = new RegExp(
  String.raw`\b(?:CA|C|AU|NZ|HK|SG|S)\$|\bA\$(?<!\b(?!to\b)[a-z]+\s*A\$)|` +
    String.raw`(?<!(?<!\d)[a-z])(?:${FOREIGN_CODES}|euros?)(?![a-z])`,
  "i",
);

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
const DOLLARS = String.raw`(?:USD\s*\$?|US\$|\$)`;
const FOREIGN = String.raw`(?:(?:${DOLLAR_CODES})\s*\$|(?:${FOREIGN_CODES})(?![a-z])|${FOREIGN_DOLLARS}|${FOREIGN_SYMBOLS})`;
const CURRENCY = String.raw`(?:(${DOLLARS}|${FOREIGN})\s*)?`;
const PERIOD = String.raw`((?:${HOUR}|${YEAR}|${OTHER})?)`;
const LABEL = String.raw`((?:(?:estimated|annual|hourly|base|target|salary|pay|compensation|wage|rate|range)[\s:]+)*)`;
/** What may touch the end of a pay range. `isPayTail` reads everything after it. */
const END = String.raw`(?=\s*(?:$|[.,;|()+&•·]|[-–—]\s|(?:plus|and|or|doe|depending|based|base|salary|pay|compensation|range)\b))`;

/**
 * "$40K – $55K", "187K-278K Annually", "$60.50 - $75", "$40/hr to $55/hr".
 *
 * The range has to open the text, and only pay wording may touch it. So a
 * percentage, a length of contract or a bonus is not read as the pay, and
 * neither is the "401k" after a single figure.
 */
const RANGE_RE = new RegExp(
  String.raw`^\s*${LABEL}${CURRENCY}${FIGURE}\s*(${FOREIGN})?\s*${PERIOD}\s*(?:[-–—]|to\b)\s*` +
    String.raw`${CURRENCY}(?!401\s*\(?k)${FIGURE}\s*(USD\b|${FOREIGN})?\s*${PERIOD}${END}`,
  "i",
);

/**
 * A figure of another currency that reads one way only: commas between groups
 * of three digits, and at most two decimals after a dot. "75,50" and "75.000"
 * mean something else where the comma is the decimal mark.
 */
const AMOUNT_RE = /^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{1,2})?$/;
/** The same for rupees, which also group as `12,00,000`. */
const LAKH_AMOUNT_RE = /^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d?(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/;

/**
 * The one currency that the marks around a range name: `""` for none, and
 * `undefined` when they name two. A bare `$` goes with any dollar.
 */
function oneCurrency(marks: Array<string | undefined>): string | undefined {
  const symbols: Record<string, string> = { "€": "EUR", "£": "GBP", US$: "USD" };
  const named = new Set<string>();
  let bare = false;
  for (const mark of marks) {
    if (!mark) continue;
    const text = mark.toUpperCase().replace(/\s/g, "");
    if (text === "$") bare = true;
    else named.add(symbols[text] ?? text.replace(/(?<=^[A-Z]{3})\$$/, ""));
  }
  if (named.size > 1) return undefined;
  const [currency] = named;
  if (!currency) return bare ? "USD" : "";
  const dollars = new RegExp(String.raw`^(?:USD|${DOLLAR_CODES}|.*\$)$`);
  return bare && !dollars.test(currency) ? undefined : currency;
}

/** Whether both texts name a period, and not the same one. */
function disagree(text: string, period: string): boolean {
  const units = [HOURLY_RE, YEARLY_RE, OTHER_PERIOD_RE];
  const named = units.findIndex((unit) => unit.test(text));
  const own = units.findIndex((unit) => unit.test(period));
  return named !== -1 && own !== -1 && named !== own;
}

/** Words that leave the figures before them the pay. */
const QUALIFIER_RE = new RegExp(
  String.raw`^(?:${HOUR}|${YEAR}|(?:base|salary|pay|compensation|wages?|rate|range|gross|usd|estimated?|est|approx(?:imately)?|employer|` +
    String.raw`doe|dependent|depend(?:s|ing)|based|commensurate with|on|upon|experience|location|skills?|qualifications?|level|negotiable|` +
    String.raw`or|more|higher|above|up|(?:full|part)[- ]?time|remote|hybrid|on-?site)(?![a-z\d]))`,
  "i",
);

/** Words that do so only where the range names its own period. */
const TERMS_RE =
  /^(?:\d+(?:\s*[-–—]\s*\d+)?\+?[\s-]*(?:(?:hours?|hrs?)(?:\s*(?:per|an?|\/)\s*(?:week|wk|day))?|weeks?|months?|years?)|contract(?:or)?|temp(?:orary)?|to hire|w-?2|1099|c2c|corp[- ]to[- ]corp|not hourly)(?![a-z\d])/i;

/** The start of something paid beside the range, or an extra with its own figure. */
const ADDITION_RE = new RegExp(
  String.raw`^(?:[+&]|w\/|(?:plus|and|with|(?:not )?including|excluding|exclusive of|before)\b|` +
    String.raw`(?:up to\s+)?(?:\$\s*\d[\d,.]*\s*k?|\d[\d.]*(?:\s*[-–—]\s*\d[\d.]*)?\s*%)\s+(?:(?:annual|yearly|target|performance|signing|sign-on)\s+)*(?:bonus|commission|equity)\b)`,
  "i",
);

/**
 * Whether the text after a range leaves it the pay.
 *
 * "(signing bonus)", ", referral fee" and "- per shift" say what the figures
 * are, so every word is read until something is added to the pay. One that is
 * not known here makes the figures something else: a missed range costs less
 * than a wrong one.
 */
function isPayTail(tail: string, period: string): boolean {
  let rest = tail;
  for (;;) {
    rest = rest.replace(/^[\s.,;|()•·–—-]+/, "");
    if (!rest || ADDITION_RE.test(rest)) return true;
    const word = QUALIFIER_RE.exec(rest);
    if (word && disagree(word[0], period)) return false;
    const known = word ?? (period ? TERMS_RE.exec(rest) : null);
    if (!known) return false;
    rest = rest.slice(known[0].length);
  }
}

/**
 * The text with no gap longer than two characters.
 *
 * The patterns here have optional parts between runs of `\s*`, so the time to
 * refuse a text grows steeply with its longest gap, and a page can pad its pay
 * with hundreds of spaces. They read any longer gap as they read two. One
 * would differ: "full time" is written with a single space.
 */
function shortGaps(text: string): string {
  return text.replace(/\s{3,}/g, "  ");
}

/**
 * Extract a min/max annual salary range from a raw salary string, in whatever
 * currency it is written. The caller knows the currency: `salaryFields` takes
 * dollars only.
 *
 * Returns no values unless the text opens with two figures written as a pay
 * range: a single figure is ambiguous (min, max or a midpoint), and two
 * unrelated ones are not a salary. A daily, weekly or monthly range returns
 * none either, because the bounds are read as annual and nothing says how many
 * units are worked. The same goes for a period that is not the range's own, and
 * for two periods or two currencies that disagree.
 */
export function parseSalaryRange(raw: string): ParsedSalaryRange {
  const none = { annualizedFromHourly: false };
  const text = shortGaps(raw);
  const range = RANGE_RE.exec(text);
  if (!range) return none;
  const [, label, before, low, lowK, after, lowPeriod, highBefore, high, highK, highAfter] = range;
  const highPeriod = range[11];
  const currency = oneCurrency([before, after, highBefore, highAfter]);
  if (currency === undefined) return none;
  const foreign = currency !== "" && currency !== "USD";

  const period = highPeriod || lowPeriod || (HOURLY_RE.test(label) ? label : "");
  // Two bare numbers with nothing that says money are not pay.
  if (!before && !highBefore && !foreign && !lowK && !highK && !period) return none;
  if (OTHER_PERIOD_RE.test(period)) return none;
  if (!period && [HOURLY_RE, OTHER_PERIOD_RE, PIECE_RE].some((unit) => unit.test(text)))
    return none;
  const tail = text.slice(range[0].length);
  if (!isPayTail(tail, period)) return none;
  if (foreign) {
    // A decimal comma read as grouping would make "75,50" a hundred times too high.
    const amount = /^(?:INR|₹)$/.test(currency) ? LAKH_AMOUNT_RE : AMOUNT_RE;
    if (!amount.test(low) || !amount.test(high)) return none;
    // "EUR 75 - 90 (USD)" is two currencies.
    if (/\busd\b/i.test(tail)) return none;
  }
  const hourly = HOURLY_RE.test(period);
  if ([label, lowPeriod, highPeriod].some((named) => disagree(named, period))) return none;

  let min = parseFloat(low.replace(/,/g, ""));
  let max = parseFloat(high.replace(/,/g, ""));
  // "$40 - 55K" names the thousands once, for both figures.
  if (lowK || (highK && min < 1000)) min *= 1000;
  if (highK) max *= 1000;
  if (max < min) return none;
  // No hour is paid like this: one of the figures is for another period.
  if (hourly && max >= (SMALL_UNIT_RE.test(currency) ? min * 100 : 10_000)) return none;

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
  if (!raw || OTHER_CURRENCY_RE.test(raw) || ANY_CASE_CURRENCY_RE.test(raw)) return {};
  const { min, max, annualizedFromHourly } = parseSalaryRange(raw);
  return {
    salary_raw: annualizedFromHourly ? `${raw} ${ANNUALIZED_MARKER}` : raw,
    salary_min: min,
    salary_max: max,
    salary_currency: "USD",
  };
}

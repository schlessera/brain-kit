/**
 * The newest rows one reader may see, read without walking the rows of anyone
 * else (#6944). Migration 146 keys every lifecycle and run rollup by its
 * principal, the kind its rollup kept and its time. A reader's rows are then a
 * few runs of index entries, each already newest first, and a page is their
 * merge: one seek per principal and kind, then one or two per row it returns.
 */
import type { VisiblePrincipals } from "./audience.js";

/** Adds one bound value and gives the numbered placeholder that reads it. */
export type Bind = (value: string | number) => string;

/**
 * Values bound by number, so SQL that repeats a condition binds it once. `size`
 * and `offset` are the placeholders of `readablePage`'s two, and `params` gives
 * every value for one of its pages.
 */
export function pageParams() {
  const bound: Array<string | number> = [];
  const bind: Bind = (value) => `?${bound.push(value) + 2}`;
  const params = (size: number, offset: number) => [size, offset, ...bound];
  return { bind, size: "?1", offset: "?2", params };
}

const LOOKUPS = {
  // Ties as `activity_lifecycle_recent` and `activity_lifecycle_session` order them.
  lifecycles: { table: "activity_lifecycle_audience", at: "accepted_at" },
  rollups: { table: "activity_rollup_audience", at: "started_at" },
} as const;

/**
 * A CTE `page(position, …, at, tie)` over the lookup of `rows`: the rows of the
 * principals in `visible`, ordered by `at DESC, tie`, as the whole table read
 * in that order and filtered would give them. `size` and `offset` are the
 * placeholders of how many to hold and how many to pass over first.
 *
 * `scope` is a condition on lookup row `x` that leads its index, and `keep`
 * one every row must also meet. A row of the audience that `keep` refuses is
 * passed over once.
 */
export function audiencePage(options: {
  rows: keyof typeof LOOKUPS;
  visible: VisiblePrincipals;
  bind: Bind;
  size: string;
  offset: string;
  scope?: string;
  keep?: string;
  /** Rows before this time only. */
  before?: number;
  /** Rows at or after this time only. */
  since?: number;
}): string {
  const { rows, visible, bind, scope, keep } = options;
  const { table, at } = LOOKUPS[rows];
  // Equal times are in the order recorded, save in the list of all lifecycles, which orders them by turn.
  const tie = rows === "lifecycles" && scope === undefined ? "turn_id" : "position";
  const pairs = visible.principals.map((run) => [run.principalId, run.kind]);
  const since = options.since === undefined ? undefined : bind(options.since);
  /** The first row of `g`'s principal and kind that meets `where`, in `order`. */
  const first = (where: string[], order: string) =>
    `(SELECT x.position FROM ${table} x WHERE ${[
      ...(scope === undefined ? [] : [scope]),
      "x.principal_id IS g.principal_id",
      "x.kept_kind IS g.kept_kind",
      ...where,
      ...(since === undefined ? [] : [`x.${at} >= ${since}`]),
      ...(keep === undefined ? [] : [keep]),
    ].join(" AND ")} ORDER BY ${order} LIMIT 1)`;
  const newest = `x.${at} DESC, x.${tie}`;
  const row = `SELECT a.position, g.principal_id, g.kept_kind, a.${at} AS at, a.${tie} AS tie`;
  return `WITH RECURSIVE
    visible(principal_id, kind) AS (
      SELECT DISTINCT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(${bind(JSON.stringify(pairs))})),
    -- A live principal's rows are all of its own kind, whatever a rollup kept; a pruned one's each of the kind kept.
    whole(principal_id) AS (
      SELECT v.principal_id FROM visible v JOIN principals p ON p.id = v.principal_id WHERE p.kind IS v.kind
      UNION ALL SELECT NULL WHERE ${bind(visible.host ? 1 : 0)} = 1),
    -- No kind, then each one stored, a seek apiece: a kind no writer knows hides no row of a principal it does not decide.
    kept(principal_id, kind) AS (
      SELECT principal_id, NULL FROM whole
      UNION ALL
      SELECT k.principal_id, x.kept_kind FROM kept k CROSS JOIN ${table} x ON x.position = (
        SELECT n.position FROM ${table} n WHERE n.principal_id IS k.principal_id
          AND n.kept_kind > COALESCE(k.kind, '') ORDER BY n.kept_kind LIMIT 1)),
    audience(principal_id, kept_kind) AS (
      SELECT principal_id, kind FROM kept
      UNION ALL SELECT v.principal_id, v.kind FROM visible v
        WHERE NOT EXISTS (SELECT 1 FROM principals p WHERE p.id = v.principal_id)),
    page(position, principal_id, kept_kind, at, tie) AS (
      ${row} FROM audience g CROSS JOIN ${table} a
        ON a.position = ${first(options.before === undefined ? [] : [`x.${at} < ${bind(options.before)}`], newest)}
      UNION ALL
      ${row} FROM page g CROSS JOIN ${table} a ON a.position = COALESCE(
        ${first([`x.${at} = g.at`, `x.${tie} > g.tie`], `x.${tie}`)},
        ${first([`x.${at} < g.at`], newest)})
      ORDER BY 4 DESC, 5 LIMIT ${options.size} OFFSET ${options.offset})`;
}

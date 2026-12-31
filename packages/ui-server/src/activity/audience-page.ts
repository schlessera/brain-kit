/**
 * The newest rows one reader may see, read without walking the rows of anyone
 * else (#6944). Migration 146 keys every lifecycle and run rollup by its
 * principal, the kind its rollup kept and its time. A reader's rows are then a
 * few runs of index entries, each already newest first, and a page is their
 * merge: one seek per principal and kind, then one or two per row it returns.
 */
import type { PrincipalKind } from "../db/principals.js";
import type { VisiblePrincipals } from "./audience.js";
import { PRINCIPAL_KINDS } from "./rollup-helpers.js";

/** Adds one bound value and gives the numbered placeholder that reads it. */
export type Bind = (value: string | number) => string;

/** Values bound by number, so SQL that repeats a condition binds it once. */
export function numberedParams(): { bind: Bind; params: Array<string | number> } {
  const params: Array<string | number> = [];
  return { params, bind: (value) => `?${params.push(value)}` };
}

const LOOKUPS = {
  // Ties as `activity_lifecycle_recent` and `activity_lifecycle_session` order them.
  lifecycles: { table: "activity_lifecycle_audience", at: "accepted_at" },
  rollups: { table: "activity_rollup_audience", at: "started_at" },
} as const;

/**
 * A CTE `page(position, …, at, tie)` over the lookup of `rows`: the newest
 * `limit` rows of the principals in `visible`, ordered by `at DESC, tie`, as
 * the whole table read in that order and filtered would give them.
 *
 * `scope` is a condition on lookup row `x` that leads its index, and `keep`
 * one every row must also meet. A row of the audience that `keep` refuses is
 * passed over once.
 */
export function audiencePage(options: {
  rows: keyof typeof LOOKUPS;
  visible: VisiblePrincipals;
  bind: Bind;
  limit: number;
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
  const kinds: Array<PrincipalKind | null> = [null, ...PRINCIPAL_KINDS];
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
    kept(kind) AS (SELECT value FROM json_each(${bind(JSON.stringify(kinds))})),
    -- A live principal's rows are all of its own kind, whatever a rollup kept; a pruned one's each of the kind kept.
    audience(principal_id, kept_kind) AS (
      SELECT v.principal_id, kept.kind FROM visible v LEFT JOIN principals p ON p.id = v.principal_id CROSS JOIN kept
      WHERE CASE WHEN p.id IS NULL THEN kept.kind IS v.kind ELSE p.kind IS v.kind END
      UNION ALL SELECT NULL, kept.kind FROM kept WHERE ${bind(visible.host ? 1 : 0)} = 1),
    page(position, principal_id, kept_kind, at, tie) AS (
      ${row} FROM audience g CROSS JOIN ${table} a
        ON a.position = ${first(options.before === undefined ? [] : [`x.${at} < ${bind(options.before)}`], newest)}
      UNION ALL
      ${row} FROM page g CROSS JOIN ${table} a ON a.position = COALESCE(
        ${first([`x.${at} = g.at`, `x.${tie} > g.tie`], `x.${tie}`)},
        ${first([`x.${at} < g.at`], newest)})
      ORDER BY 4 DESC, 5 LIMIT ${bind(options.limit)})`;
}

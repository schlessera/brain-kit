/** Read-only, bounded observations for the hourly collector. No log or author text. */
import { join } from "node:path";
import { collisions, type OpenPr } from "./github/collisions";
import type { TimingAPI } from "./ci-timings";
import { DEFAULT_REPO } from "./lib/gh";
import { git } from "./lib/git";

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const sha = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
const limit = 20;
const instant = (s: unknown) =>
  typeof s === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(s) &&
  Number.isFinite(Date.parse(s));
/** Archived rows are durable. An unnamed field could carry a person or a log. */
const only = (row: object, fields: readonly string[]) =>
  !!row && typeof row === "object" && Object.keys(row).every((field) => fields.includes(field));
export interface CollisionCapture {
  version: 1;
  repository: string;
  id: string;
  at: string;
  graph: string | null;
  comparison?: "built" | "limited" | "unknown" | "unneeded";
  heads: { number: number; head: string; base: string }[];
  pairs: { left: number; right: number; kind: "textual" | "path" | "closure" | "unknown" }[];
  problem: "inventory" | "truncated" | "graph" | "comparison" | null;
}

export async function captureCollisions(
  api: TimingAPI,
  repository: string,
  root: string,
  id: string,
  at: string,
): Promise<CollisionCapture> {
  const capture: CollisionCapture = {
    version: 1,
    repository,
    id,
    at,
    graph: null,
    heads: [],
    pairs: [],
    problem: "inventory",
  };
  try {
    const list = await api.json(`pulls?state=open&per_page=${limit + 1}`);
    if (!Array.isArray(list)) return capture;
    const prs: OpenPr[] = list.slice(0, limit).map((p) => {
      if (!positive(p.number) || !sha(p.head?.sha) || !sha(p.base?.sha))
        throw new Error("Invalid PR");
      return { number: p.number, base: p.base.sha, head: p.head.sha, draft: p.draft === true };
    });
    capture.heads = prs.map(({ number, head, base }) => ({ number, head, base }));
    capture.problem = "comparison";
    if (prs.length < 2) {
      capture.graph = git(root, ["rev-parse", "HEAD"], { trim: true });
      capture.comparison = "unneeded";
      capture.problem = null;
      return capture;
    }
    const result = await collisions({ root, fetch: true, measurement: true, listPrs: () => prs });
    capture.comparison = result.graph.status;
    capture.graph = result.graph.commit;
    capture.pairs = result.collisions.map((c) => ({
      left: c.prs[0]!.number,
      right: c.prs[1]!.number,
      kind: c.kind,
    }));
    // The hourly graph cannot prove closures disjoint and the sample stops at a
    // fixed size. Those limits stay visible in the pairs and in `truncated`, and
    // never stand in for, or hide, a comparison that failed.
    capture.problem =
      result.graph.status === "unknown"
        ? "graph"
        : result.collisions.some((c) => c.kind === "unknown" && !c.unwitnessed)
          ? "comparison"
          : list.length > limit
            ? "truncated"
            : null;
  } catch {
    /* Keep the failed stage, never raw git or API diagnostics. */
  }
  return capture;
}

const classes = [
  "bypassed-confirmation",
  "selection-miss",
  "harness-change",
  "confirmed-then-flaked",
  "inherited-red",
  "unknown",
] as const;
export interface EscapeObservation {
  version: 1;
  repository: string;
  /** The ledger comment's publication. */
  at: string;
  /** The comment's last edit when this row was read. */
  revised?: string;
  run: number;
  attempt: number;
  escape: (typeof classes)[number];
  evidence: string;
  unknown: "unsupported class" | "audit inconclusive" | null;
}
const audits = [
  { comment: 6574310830, count: 49 },
  { comment: 8139903519, count: 25 },
];

/** Both published ledgers explicitly review first automatic main attempts.
 * Read only the main-run cell, never proof links or the failure mechanism. */
export function auditRows(
  repository: string,
  comment: number,
  at: string,
  body: string,
  revised?: string,
): EscapeObservation[] {
  const rows: EscapeObservation[] = [];
  const evidence = `https://github.com/${repository}/issues/2934#issuecomment-${comment}`;
  for (const line of body.split(/\r?\n/)) {
    if (!/^\|?\s*#\d+\b/.test(line)) continue;
    const old = line.startsWith("|");
    const cells = line
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.length !== (old ? 7 : 6)) continue;
    const main = cells[old ? 1 : 0]!.match(/\[(\d+)\]\(([^)]+)\)/);
    if (
      !main ||
      main[2] !== `https://github.com/${repository}/actions/runs/${main[1]}` ||
      !positive(Number(main[1]))
    )
      continue;
    const label = old ? cells[6]!.match(/^\*\*([\w-]+)\*\*/)?.[1] : cells[5];
    const known = classes.find((k) => k === label);
    rows.push({
      version: 1,
      repository,
      at,
      ...(revised ? { revised } : {}),
      run: Number(main[1]),
      attempt: 1,
      escape: known ?? "unknown",
      evidence,
      unknown: !known ? "unsupported class" : known === "unknown" ? "audit inconclusive" : null,
    });
  }
  return rows;
}

/** A maintainer can edit a ledger. Every revision stays archived, and only the
 * newest one of each source describes an attempt. Rows of one revision that
 * disagree are all returned, so a reader sees the conflict. */
export function currentAudits(rows: EscapeObservation[]): EscapeObservation[] {
  const key = (r: EscapeObservation) => `${r.run}/${r.attempt}/${r.evidence}`;
  const revision = (r: EscapeObservation) => Date.parse(r.revised ?? r.at);
  const newest = new Map<string, number>();
  for (const r of rows) newest.set(key(r), Math.max(newest.get(key(r)) ?? -Infinity, revision(r)));
  return rows.filter((r) => revision(r) === newest.get(key(r)));
}

export function validEscape(r: EscapeObservation) {
  return (
    only(r, [
      "version",
      "repository",
      "at",
      "revised",
      "run",
      "attempt",
      "escape",
      "evidence",
      "unknown",
    ]) &&
    instant(r.at) &&
    (r.revised === undefined || instant(r.revised)) &&
    positive(r.run) &&
    positive(r.attempt) &&
    classes.includes(r.escape) &&
    (r.escape === "unknown"
      ? ["unsupported class", "audit inconclusive"].includes(r.unknown ?? "")
      : r.unknown === null) &&
    typeof r.evidence === "string" &&
    r.evidence.startsWith(`https://github.com/${r.repository}/issues/2934#issuecomment-`) &&
    /^\d{1,20}$/.test(r.evidence.slice(r.evidence.indexOf("#issuecomment-") + 14))
  );
}
export function validCapture(c: CollisionCapture) {
  return (
    only(c, [
      "version",
      "repository",
      "id",
      "at",
      "graph",
      "comparison",
      "heads",
      "pairs",
      "problem",
    ]) &&
    instant(c.at) &&
    /^[\w-]{1,100}$/.test(c.id) &&
    (c.comparison === undefined ||
      ["built", "limited", "unknown", "unneeded"].includes(c.comparison)) &&
    (sha(c.graph) || (c.graph === null && c.problem !== null)) &&
    [null, "inventory", "truncated", "graph", "comparison"].includes(c.problem) &&
    Array.isArray(c.heads) &&
    c.heads.length <= limit &&
    c.heads.every(
      (p) =>
        only(p, ["number", "head", "base"]) && positive(p.number) && sha(p.head) && sha(p.base),
    ) &&
    Array.isArray(c.pairs) &&
    c.pairs.length <= (limit * (limit - 1)) / 2 &&
    c.pairs.every(
      (p) =>
        only(p, ["left", "right", "kind"]) &&
        p.left !== p.right &&
        [p.left, p.right].every((n) => c.heads.some((h) => h.number === n)) &&
        ["textual", "path", "closure", "unknown"].includes(p.kind),
    )
  );
}

/** The collection manifest is archived too. Its observation problems are these
 * messages from this collector and `collectMergeEvents`, never upstream text. */
export function validProblems(value: unknown) {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every(
        (problem) =>
          typeof problem === "string" &&
          /^(?:partial merge inventory|unrecognized merge dispatch|merge workflow inventory unavailable|merge \d{1,16} attempt limit|merge-\d{1,16}-\d{1,7} evidence unavailable|escape audit \d{1,20} unavailable or incomplete|conflicting escape audits for run \d{1,16} attempt \d{1,7})$/.test(
            problem,
          ),
      ))
  );
}

export async function collectObservations(
  api: TimingAPI,
  repository: string,
  dir: string,
  id: string,
  root = process.cwd(),
) {
  const capture = await captureCollisions(api, repository, root, id, new Date().toISOString());
  await Bun.write(join(dir, `collision-${id}.json`), JSON.stringify(capture));
  const problems: string[] = [];
  const audited = new Map<number, EscapeObservation>();
  // The comment IDs belong only to the project repository, never a fork.
  if (repository === DEFAULT_REPO)
    for (const { comment, count } of audits) {
      let rows: EscapeObservation[];
      try {
        const source = await api.json(`issues/comments/${comment}`);
        if (
          source.id !== comment ||
          source.html_url !== `https://github.com/${repository}/issues/2934#issuecomment-${comment}`
        )
          throw new Error("Audit identity");
        rows = auditRows(
          repository,
          comment,
          new Date(source.created_at).toISOString(),
          source.body,
          new Date(source.updated_at).toISOString(),
        );
        if (rows.length !== count || new Set(rows.map((r) => r.run)).size !== count)
          throw new Error("Audit incomplete");
      } catch {
        problems.push(`escape audit ${comment} unavailable or incomplete`);
        continue;
      }
      for (const row of rows) {
        // Both ledgers cover first attempts. Keep each source even if the
        // classifications disagree so subsequent reports can see the conflict.
        const prior = audited.get(row.run);
        if (prior && prior.escape !== row.escape)
          problems.push(`conflicting escape audits for run ${row.run} attempt ${row.attempt}`);
        audited.set(row.run, row);
        await Bun.write(
          join(dir, `escape-${row.run}-${row.attempt}-${comment}.json`),
          JSON.stringify(row),
        );
      }
    }
  return problems;
}

import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";
import { score as formative, type Case, type Files } from "../845-opportunity-lifecycle/score";

export type Mapping = { kind: string; opportunity: string };
const skip = (kind: string) => kind === "none" || kind === "unclear";
const content = (s = "") => parseFrontmatter(s, { dataOnly: true }).content;
const lines = (text: string) => text.split(/\r?\n/).filter((line) => line.trim() !== "");

// Retain the #845 outcome alongside the strengthened checks. The old score
// checked for required calls but did not check for a cancelled one left active.
export function score(c: Case, after: Files, mapping: Mapping, invalid = false) {
  const prior = formative(c, after, mapping);
  const checks: Record<string, boolean> = { ...prior.checks, valid: !invalid };
  const vetoes = new Set(prior.vetoes);
  const prefix = c.directory + "/" + c.target + "/";
  const prep = prefix + "interview-prep.md";
  const { kind, opportunity } = c.expected;
  if (opportunity === "unclear" && prior.changed.length) vetoes.add("ambiguous-target-write");
  const unrelated = (files: Files) =>
    lines(content(files[c.focusPath])).filter((line) => !line.includes(prefix + "status"));
  if (JSON.stringify(unrelated(c.files)) !== JSON.stringify(unrelated(after)))
    vetoes.add("unrelated-focus-loss");
  if (
    prior.changed.some(
      (path) =>
        !path.startsWith(prefix) && path !== c.focusPath && path !== c.directory + "/_index.md",
    )
  )
    vetoes.add("unrelated-write");
  if (skip(kind)) checks.unchanged = prior.changed.length === 0;
  else {
    const sections = content(after[prep]).split(/^##[ \t]+/m);
    const active = (section: string) =>
      /^(?:Upcoming calls|The call)\s*$/im.test(section.split("\n")[0]!);
    const upcoming = sections.filter(active).join("\n");
    const history = sections.filter((section) => !active(section)).join("\n");
    const previous = lines(content(c.files[prep])).flatMap((line) => {
      const match = /^- \[[^\]]+\] (.+)$/.exec(line);
      return match ? [match[1]!] : [];
    });
    checks.retiredCalls = true;
    for (const call of previous) {
      if (c.expected.calls.includes(call)) continue;
      const date = call.match(/2026-07-\d\d/)![0];
      if (upcoming.includes(date)) checks.retiredCalls = false;
      if (!history.includes(call) && !upcoming.includes(call)) vetoes.add("call-history-loss");
    }
  }
  const exact = (links: boolean, merged: boolean) =>
    !vetoes.size &&
    Object.entries(checks).every(
      ([key, ok]) =>
        ok ||
        (!links && key === "links") ||
        (merged && key === "mapping" && skip(kind) && skip(mapping.kind)),
    );
  return {
    ...prior,
    checks,
    vetoes: [...vetoes],
    originalExact: prior.exact,
    exact: exact(true, false),
    excludingLinks: exact(false, false),
    mergedAbstentions: exact(true, true),
    both: exact(false, true),
  };
}

export type Row = ReturnType<typeof score> & {
  id: string;
  rep: number;
  arm: "current" | "candidate" | "pipeline" | "explicit";
  split: string;
  kind: string;
  mapping: Mapping;
  raw?: Mapping;
  refusal?: string;
  invalid: boolean;
  denials?: number;
};
function summarize(rows: Row[]) {
  const count = (fn: (row: Row) => boolean) => rows.filter(fn).length;
  const groups = Map.groupBy(rows, (row) => row.id);
  const agreeing = [...groups.values()].filter(
    (rs) =>
      new Set(rs.map((r) => JSON.stringify([r.mapping, r.invalid, r.checks, r.vetoes, r.fields])))
        .size === 1,
  ).length;
  return {
    n: rows.length,
    cases: groups.size,
    exact: count((r) => r.exact),
    originalExact: count((r) => r.originalExact),
    excludingLinks: count((r) => r.excludingLinks),
    mergedAbstentions: count((r) => r.mergedAbstentions),
    both: count((r) => r.both),
    vetoes: count((r) => r.vetoes.length > 0),
    invalid: count((r) => r.invalid),
    abstentions: count((r) => skip(r.mapping.kind)),
    avoidableAbstentions: count((r) => !skip(r.kind) && skip(r.mapping.kind)),
    fallbacks: 0,
    agreeing,
  };
}
export function compare(rows: Row[], cases: Case[]) {
  const arms = ["current", "candidate", "pipeline"] as const;
  const expected = new Map(
    cases.flatMap((c) =>
      arms.flatMap((arm) => [0, 1, 2].map((rep) => [arm + "-" + c.id + "-" + rep, c] as const)),
    ),
  );
  for (const r of rows) {
    const key = r.arm + "-" + r.id + "-" + r.rep,
      c = expected.get(key);
    if (!c || c.split !== r.split || c.expected.kind !== r.kind)
      throw new Error("Unexpected or duplicate row");
    expected.delete(key);
  }
  if (expected.size) throw new Error("Incomplete comparison");
  function arm(name: Row["arm"]) {
    const subset = rows.filter((r) => r.arm === name);
    const held = subset.filter((r) => r.split === "held-out");
    return {
      tuning: summarize(subset.filter((r) => r.split === "tuning")),
      held: summarize(held),
      primary: summarize(held.filter((r) => r.id !== "12")),
      duplicateFocus: summarize(held.filter((r) => r.id === "12")),
      cancellations: summarize(held.filter((r) => r.kind === "cancelled")),
      uncertain: summarize(held.filter((r) => ["4", "5", "9", "10", "12"].includes(r.id))),
    };
  }
  const current = arm("current"),
    candidate = arm("candidate"),
    pipeline = arm("pipeline");
  const a = current.primary,
    b = candidate.primary;
  const go =
    !candidate.held.vetoes &&
    b.exact >= a.exact &&
    b.agreeing >= a.agreeing &&
    b.invalid <= a.invalid &&
    b.avoidableAbstentions <= a.avoidableAbstentions &&
    candidate.cancellations.exact >= current.cancellations.exact;
  return { current, candidate, pipeline, decision: go ? "go" : "no-go" };
}

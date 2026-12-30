import type { Metric, Run } from "../results";

export type DisplayRun = Omit<Run, "observations"> & { group: string; current: boolean };
export type ChartData = { id: string; runs: DisplayRun[] };
type Option = Omit<Metric, "value"> & { key: string; issue: number; rubric: string | null };
type Axis = "x" | "y";
export type Theme = "paper" | "dark";
export function escape(value: unknown) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
function matches(r: DisplayRun, m: Metric, o: Option) {
  return (
    r.identity.issue === o.issue &&
    r.identity.rubric === o.rubric &&
    m.id === o.id &&
    m.unit === o.unit &&
    m.definition === o.definition &&
    m.denominator === o.denominator
  );
}
export function label(r: DisplayRun) {
  const i = r.identity;
  return [
    i.arm,
    i.model,
    i.arm === "candidate" && i.parameters.summaryModel
      ? "summaries " + i.parameters.summaryModel
      : null,
    i.parameters.tagModel ? "tags " + i.parameters.tagModel : null,
    i.parameters.verification ? "verification" : null,
    i.requestedEffort ?? "effort not recorded",
    i.parameters.withDiff ? "with diff" : null,
    r.mode === "offline" ? "offline" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function losses(o: Run["outcomes"], positiveOnly = false) {
  return Object.entries(o.destructive)
    .filter(([, n]) => !positiveOnly || n > 0)
    .map(([k, v]) =>
      k === "bandLeaked"
        ? "Band leaks " + v + " of " + (o.bandDenominator ?? "unknown")
        : k + " " + v,
    );
}
export function safety(r: DisplayRun) {
  const o = r.outcomes;
  return {
    vetoes: o.vetoes ?? "unknown",
    destructive: losses(o).join(", ") || "unknown",
    pending: o.pending ?? "not recorded",
  };
}
export function options(data: ChartData) {
  const choices: Option[] = [];
  for (const r of data.runs)
    for (const m of r.metrics) {
      // Older exports included leaks in metrics. Neither safety counts nor
      // briefings still awaiting judgment are performance axes.
      if (m.id === "bandLeaked" || m.id === "collected") continue;
      if (m.value === null || r.kind === "reused" || choices.some((o) => matches(r, m, o)))
        continue;
      const { value: _value, ...meta } = m;
      const nth = choices.filter((o) => o.id === m.id).length + 1;
      choices.push({
        ...meta,
        key: nth === 1 ? m.id : m.id + "-" + nth,
        issue: r.identity.issue,
        rubric: r.identity.rubric,
      });
    }
  return choices;
}
export function unit(m: Option) {
  return m.unit === "count" && m.denominator !== null
    ? "of " + m.denominator
    : m.unit + (m.denominator !== null ? " · denominator " + m.denominator : "");
}
export function direction(m: Option, axis: Axis) {
  if (m.preference === "higher") return "higher is better " + (axis === "y" ? "↑" : "→");
  if (m.preference === "lower") return "lower is better " + (axis === "y" ? "↓" : "←");
  return "";
}
function range(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return {
    median: sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2,
    extent: sorted.length > 1 ? [sorted[0], sorted.at(-1)!] : null,
  };
}
function failure(r: DisplayRun, axes: Option[]) {
  if (r.status !== "complete") return r.status + (r.stop ? " · " + r.stop : "");
  if (r.kind === "reused") return "Reused evidence";
  for (const o of axes) {
    const m = r.metrics.find((m) => m.id === o.id);
    if (!m || m.value === null) return "Missing " + o.label;
    if (!matches(r, m, o))
      return (
        "Not comparable on these axes · " +
        (r.identity.issue !== o.issue
          ? "case set #" + r.identity.issue
          : m.denominator !== o.denominator
            ? "denominator " + m.denominator + " ≠ " + o.denominator
            : "different definition or rubric")
      );
  }
  return null;
}
export function select(data: ChartData, query: URLSearchParams, theme: Theme) {
  const choices = options(data);
  if (!choices.length) throw Error("No quantitative evidence");
  const notices: string[] = [];
  const primary = choices.find((o) => o.role === "headline") ?? choices[0];
  const secondary =
    choices.find((o) => o.role === "secondary" && o.issue === primary.issue) ?? null;
  const defaults = { x: secondary?.key ?? "none", y: primary.key };
  function pick(axis: Axis) {
    const key = query.get(axis) ?? defaults[axis];
    if (key === "none" && axis === "x") return null;
    const choice = choices.find((o) => o.key === key);
    if (!choice) notices.push("Unknown " + axis.toUpperCase() + " metric. Restored default.");
    return choice ?? (axis === "x" ? secondary : primary);
  }
  const x = pick("x"),
    y = pick("y")!;
  const view = query.get("view") === "individual" ? "individual" : "summary";
  if (query.has("view") && !["individual", "summary"].includes(query.get("view")!))
    notices.push("Unknown view. Restored Summary.");
  const axes = x ? [x, y] : [y];
  const unique = [...new Map(data.runs.map((r) => [r.id, r])).values()];
  if (unique.some((r) => r.identity.scenario !== data.id)) throw Error("Mixed scenarios");
  const included: DisplayRun[] = [],
    excluded: { run: DisplayRun; reason: string }[] = [];
  for (const r of unique) {
    const reason = failure(r, axes);
    if (reason) excluded.push({ run: r, reason });
    else included.push(r);
  }
  const value = (r: DisplayRun, o: Option) => r.metrics.find((m) => m.id === o.id)!.value!;
  function scale(o: Option | null, axis: Axis) {
    const requested = query.get(axis + "s");
    const allowed = o?.scale === "log-allowed";
    const disabled = !allowed
      ? "Linear only"
      : !included.length
        ? "No paired values"
        : included.some((r) => value(r, o!) <= 0)
          ? "Values at or below 0"
          : null;
    if (requested === "log" && disabled) notices.push("Scale set to linear · " + disabled);
    if (requested && !["linear", "log"].includes(requested))
      notices.push("Unknown scale. Restored linear.");
    const log = requested === "log" && !disabled;
    return {
      metric: o,
      log,
      disabled,
      title: o
        ? [o.label, unit(o), direction(o, x ? axis : "x"), log ? "log scale" : "linear"]
            .filter(Boolean)
            .join(" · ")
        : "None",
    };
  }
  const horizontal = scale(x, "x"),
    vertical = scale(y, "y");
  included.sort((a, b) => Number(b.kind === "shipped") - Number(a.kind === "shipped"));
  const groups = Map.groupBy(included, (r) => r.group);
  const points = [...groups.values()].flatMap((group) =>
    (view === "summary" ? [group] : group.map((r) => [r])).map((runs) => {
      const first = runs[0],
        pending = runs.some((r) => r.outcomes.pending);
      return {
        label: label(first),
        runs,
        x: x ? range(runs.map((r) => value(r, x))) : null,
        y: range(runs.map((r) => value(r, y))),
        shipped: first.kind === "shipped",
        pending,
        status: pending
          ? "○ provisional · ▲ pending"
          : first.kind === "shipped"
            ? "◉ Shipped path"
            : "● complete",
      };
    }),
  );
  const state = {
    view,
    x: x?.key ?? "none",
    y: y.key,
    xs: horizontal.log ? "log" : "linear",
    ys: vertical.log ? "log" : "linear",
  };
  const caption =
    view === "summary"
      ? "Summary · paired medians and observed min–max across independent runs. A point need not match any single run."
      : "Individual runs · one point per independent run. Repetitions within a run are not shown separately.";
  return {
    scenario: data.id,
    theme,
    state,
    defaults,
    choices,
    notices,
    horizontal,
    vertical,
    caption,
    points,
    excluded,
  };
}
export type Selection = ReturnType<typeof select>;
export function filename(s: Selection) {
  const { x, y, view, xs, ys } = s.state;
  return (
    s.scenario +
    "__" +
    y +
    "-vs-" +
    x +
    "__" +
    view +
    (xs === "log" ? "__xlog" : "") +
    (ys === "log" ? "__ylog" : "")
  );
}
export function display(r: ReturnType<typeof range> | null) {
  return r ? String(r.median) + (r.extent ? " (" + r.extent.join("–") + ")" : "") : "—";
}
/** An excluded value keeps its own meaning, because the column title describes the axis. */
function excludedValue(r: DisplayRun, o: Option | null) {
  const m = o && r.metrics.find((m) => m.id === o.id);
  if (!m || m.value === null) return "—";
  if (matches(r, m, o)) return String(m.value);
  const own = unit({ ...m, key: "", issue: r.identity.issue, rubric: r.identity.rubric });
  return m.value + " · " + (m.definition === o.definition ? "" : m.label + " · ") + own;
}
export function rows(s: Selection) {
  const names = [
    "Group",
    "Configuration",
    "Status",
    s.horizontal.title,
    s.vertical.title,
    "Paired runs",
    "Reps/run",
    "Run IDs",
    "Dates",
    "Measured commits",
    "Recording commits",
    "Review SHA-256",
    "Vetoes",
    "Destructive",
    "Pending",
    "Exclusion",
  ];
  const line = (
    runs: DisplayRun[],
    status: string,
    x: string,
    y: string,
    number: string,
    reason: string,
  ) => {
    const join = (read: (r: DisplayRun) => unknown) =>
      runs.map((r) => read(r) ?? "unknown").join(" · ");
    return [
      number,
      label(runs[0]),
      status,
      x,
      y,
      reason ? "0" : String(runs.length),
      join((r) => r.identity.repetitions),
      join((r) => r.id),
      join((r) => r.date),
      join((r) => r.identity.source),
      join((r) => r.evidence.commit),
      join((r) => r.evidence.review?.sha256 ?? "none attached"),
      join((r) => safety(r).vetoes),
      join((r) => safety(r).destructive),
      join((r) => safety(r).pending),
      reason,
    ];
  };
  return [
    names,
    ...s.points.map((p, i) =>
      line(p.runs, p.status, display(p.x), display(p.y), String(i + 1), ""),
    ),
    ...s.excluded.map(({ run, reason }) =>
      line(
        [run],
        run.outcomes.pending ? "○ provisional · ▲ pending" : run.status,
        excludedValue(run, s.horizontal.metric),
        excludedValue(run, s.vertical.metric),
        "—",
        reason,
      ),
    ),
  ];
}
export function footer(s: Selection) {
  return [
    s.scenario + " · " + s.state.view + " · " + s.theme,
    s.caption,
    ...[s.horizontal, s.vertical]
      .filter((a) => a.metric)
      .map((a) => a.title + " · " + a.metric!.definition),
    ...s.points.map((p, i) => `[${i + 1}] ${p.label} · ${p.status} · ${p.runs.length} run(s)`),
    ...s.excluded.map((e) => "Excluded · " + label(e.run) + " · " + e.reason),
    ...[...s.points.flatMap((p) => p.runs), ...s.excluded.map((e) => e.run)].map((r) => {
      const status = safety(r),
        review = r.evidence.review;
      return (
        `${r.id.slice(0, 10)} · ${r.date ?? "date unknown"} · source ${r.identity.source ?? "unknown"} · recorded ${r.evidence.commit} · vetoes ${status.vetoes} · ${status.destructive} · pending ${status.pending}` +
        (review ? ` · review ${review.judge} ${review.sha256}` : "")
      );
    }),
  ];
}
export function csv(s: Selection) {
  return (
    [...rows(s), ...footer(s).map((text) => [text])]
      .map((row) => row.map((c) => '"' + c.replaceAll('"', '""') + '"').join(","))
      .join("\r\n") + "\r\n"
  );
}

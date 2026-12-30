import { expect, test } from "bun:test";
import { discover, evidence } from "../evals/catalog";
import { results, canonical, groupKey } from "../evals/results";
import { select, csv, filename, direction, rows, type DisplayRun } from "../evals/viewer/chart";
import { figure } from "../evals/viewer/figure";

const home = discover().find((s) => s.id.startsWith("1416-"))!;
const source = results(home).find((r) => r.kind === "shipped")!;
function run(id: string, x: number | null, y: number | null): DisplayRun {
  const r = structuredClone(source);
  r.metrics[0].value = y;
  r.metrics[1].value = x;
  return { ...r, group: "compatible", id, current: id === "1" };
}
function chart(runs: DisplayRun[], query = "") {
  return select({ runs, id: home.id }, new URLSearchParams(query), "paper");
}
test("paired independent runs determine both medians, both ranges and all exclusions", () => {
  const data = [run("1", 40, 2), run("2", 80, 18), run("3", null, 42), run("4", 1, null)];
  const before = canonical(data);
  const s = chart(data);
  expect(s.points).toHaveLength(1);
  expect(s.points[0].x).toEqual({ median: 60, extent: [40, 80] });
  expect(s.points[0].y).toEqual({ median: 10, extent: [2, 18] });
  expect(s.excluded.map((r) => r.reason)).toEqual([
    "Missing Median latency",
    "Missing Fully correct",
  ]);
  expect(chart(data, "view=individual").points).toHaveLength(2);
  expect(chart(data, "x=none").points[0].runs).toHaveLength(3);
  expect(chart([data[0], data[0]]).points[0].x?.extent).toBeNull();
  expect(
    chart(Array.from({ length: 10 }, (_, i) => run(String(i), i, i))).points[0].y.extent,
  ).toEqual([0, 9]);
  expect(canonical(data)).toEqual(before);
});
test("differing definitions, reused evidence and incomplete runs stay visible outside the plot", () => {
  const good = run("1", 2, 3),
    den = run("2", 2, 3),
    rubric = run("3", 2, 3);
  den.metrics[0].denominator = 56;
  rubric.identity.rubric = "other";
  const s = chart([
    good,
    den,
    rubric,
    { ...run("4", 1, 2), status: "partial" },
    { ...run("5", 1, 2), status: "invalid" },
    { ...run("6", 1, 2), kind: "reused" },
  ]);
  expect(s.points[0].runs.map((r) => r.id)).toEqual(["1"]);
  expect(s.excluded).toHaveLength(5);
  expect(csv(s)).toContain("denominator 56 ≠ 42");
  expect(csv(s)).toContain("different definition or rubric");
  const raw = [good, run("2", 2, 3)].map((r) => ({
    ...r,
    group: groupKey({ ...r, observations: source.observations }),
  }));
  expect(chart(raw).points).toHaveLength(2);
});
test("authored preference follows axes; neutral is silent and logs require all eligible values", () => {
  const a = run("1", 25, 42),
    b = run("2", 0, 15);
  const s = chart([a], "xs=log&ys=log");
  expect(s.horizontal.title).toContain("lower is better ←");
  expect(s.vertical.title).toContain("higher is better ↑");
  expect(s.vertical.log).toBe(false);
  expect(s.horizontal.log).toBe(true);
  expect(direction({ ...s.horizontal.metric!, preference: "none" }, "y")).toBe("");
  expect(chart([a], "x=pass&y=latency").vertical.title).toContain("lower is better ↓");
  expect(filename(s)).toEndWith("__xlog");
  const zero = chart([a, b], "xs=log");
  expect(zero.horizontal.log).toBe(false);
  expect(zero.notices.join(" ")).toContain("at or below 0");
  expect(zero.points[0].x?.extent).toEqual([0, 25]);
  expect(figure(zero)).not.toContain("NaN");
  expect(chart([a], "x=missing&y=no").notices).toHaveLength(2);
});
test("provisional status, real values and provenance survive every exported view", () => {
  const a = run("1", 50, 24);
  a.outcomes.pending = 2;
  for (const query of ["", "view=individual&xs=log", "x=none"]) {
    const s = chart([a], query);
    const bytes = figure(s, false, true);
    expect(bytes).toBe(figure(chart([a], query), false, true));
    expect(bytes).toContain("○ provisional · ▲ pending");
    expect(bytes).not.toMatch(/\bCI\b|confidence/i);
    expect(csv(s)).toContain(a.evidence.commit);
    expect(rows(s)[1]).toContain("24");
    expect([s.vertical.metric?.id, s.horizontal.metric?.id]).not.toContain("pending");
  }
});

test("metric strips use horizontal directions in chart, export and data table", () => {
  for (const [id, title] of [
    ["latency", "lower is better ←"],
    ["pass", "higher is better →"],
  ]) {
    const s = chart([run("1", 40, 2)], "x=none&y=" + id);
    expect(s.vertical.title).toContain(title);
    expect(figure(s, false, true)).toContain(title);
    expect(csv(s)).toContain(title);
    expect(JSON.stringify(s)).toContain(title);
    expect(rows(s)[0][4]).toContain(title);
  }
});

import { pageModel } from "../evals/viewer/pages";
test("extraction leaks retain their band denominator in safety only", () => {
  const data = pageModel(homeByIssue(3434));
  const legacy = data.runs.find((r) => r.identity.issue === 4090 && r.identity.arm === "judge")!;
  legacy.metrics.push({ ...legacy.metrics[0], id: "bandLeaked", value: 6 });
  const s = select(data, new URLSearchParams("x=bandLeaked&y=bandLeaked-2"), "paper");
  expect(s.choices.some((o) => o.id === "bandLeaked")).toBe(false);
  expect(s.notices).toHaveLength(2);
  expect(s.state).toMatchObject(s.defaults);
  expect(csv(s)).toContain("Band leaks 6 of 66");
  expect(figure(s, false, true)).toContain("Band leaks 6 of 66");
  expect(data.safety.join(" ")).toContain("Band leaks 6 of 66");
});
function homeByIssue(issue: number) {
  return discover().find((h) => h.sets[0].issue === issue)!;
}
test("candidate labels identify the import summary generator in tables and exports", () => {
  const data = pageModel(homeByIssue(850));
  const s = select(data, new URLSearchParams(), "paper");
  for (const name of ["sonnet", "haiku"]) {
    const text = "candidate · jev-1.13.0 · summaries claude-" + name + "-5-5";
    expect(s.points.some((p) => p.label.includes(text))).toBe(true);
    expect(csv(s)).toContain(text);
    expect(figure(s, false, true)).toContain(text);
  }
});

test("excluded rows keep their own values and denominators in the table and CSV", () => {
  const data = pageModel(homeByIssue(843));
  const s = select(data, new URLSearchParams("view=individual"), "paper");
  const table = rows(s);
  const haiku = table.find((r) => r[1].startsWith("current · claude-haiku-5-5"))!;
  expect(haiku[3]).toBe("1");
  expect(haiku[4]).toMatch(/^0\.6585365853658537 · .*denominator 41$/);
  expect(haiku.at(-1)).toContain("denominator 41 ≠ 36");
  expect(csv(s)).toContain(haiku[4]);
  // They stay outside the plot, and reused evidence shows its values too.
  expect(s.points.flatMap((p) => p.runs.map((r) => r.id))).not.toContain(haiku[7]);
  const reused = table.filter((r) => r.at(-1) === "Reused evidence");
  expect(reused.length).toBeGreaterThan(0);
  expect(reused.every((r) => r[3] !== "—" && r[4] !== "—")).toBe(true);
  const missing = rows(chart([run("1", 40, 2), run("2", null, 18)]));
  expect(missing.at(-1)!.slice(3, 5)).toEqual(["—", "18"]);
});

function markers(svg: string, phone: boolean) {
  return [
    ...svg.matchAll(/<text x="([^"]+)" y="([^"]+)" text-anchor="(\w+)"[^>]*>(\[\d+\][^<]*)</g),
  ].map(([, x, y, anchor, text]) => {
    const width = text.length * (phone ? 6 : 8);
    const left = anchor === "end" ? +x - width : +x;
    return { left, right: left + width, y: +y, text };
  });
}
function overlaps(boxes: ReturnType<typeof markers>) {
  return boxes.flatMap((a, i) =>
    boxes
      .slice(0, i)
      .filter((b) => a.right > b.left && a.left < b.right && Math.abs(a.y - b.y) < 11)
      .map((b) => b.text + a.text),
  );
}
test("every real chart keeps its numbered markers apart on phone and desktop", () => {
  for (const home of discover()) {
    // Nobody has measured #922 yet, so it has no chart. Every other scenario must have one.
    if (home.id === "922-answer-blocks" && !home.sets.flatMap(evidence).length) continue;
    const data = pageModel(home);
    const defaults = select(data, new URLSearchParams(), "paper");
    const queries = [
      "",
      "view=individual",
      ...defaults.choices.flatMap((y) =>
        defaults.choices
          .filter((x) => x !== y && x.issue === y.issue && [x, y].some((o) => o.id === "facts"))
          .map((x) => "view=individual&x=" + x.key + "&y=" + y.key),
      ),
    ];
    for (const query of queries) {
      const s = select(data, new URLSearchParams(query), "paper");
      for (const phone of [true, false]) {
        const boxes = markers(figure(s, phone), phone);
        expect([home.id, query, boxes.length]).toEqual([home.id, query, s.points.length]);
        expect([home.id, query, overlaps(boxes)]).toEqual([home.id, query, []]);
      }
    }
  }
});
test("thirty equal points still have thirty separate markers", () => {
  const crowd = Array.from({ length: 30 }, (_, i) => ({
    ...run(String(i), 40, 2),
    group: "g" + i,
  }));
  for (const phone of [true, false]) {
    const boxes = markers(figure(chart(crowd), phone), phone);
    expect(boxes).toHaveLength(30);
    expect(overlaps(boxes)).toEqual([]);
  }
});

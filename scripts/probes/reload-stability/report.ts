// Summarize a completed, unfiltered run. Keep incomplete loads in the counts.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import type { Trace } from "./observe.ts";

const directory = process.argv[2];
if (!directory) throw new Error("Pass the output directory from run.sh");
const results: {
  cache: string;
  scenario: string;
  focused: boolean;
  flash: boolean;
  rewrap: boolean;
  cls: number;
  fcp?: number;
  content?: number;
  hit: number | null;
}[] = [];
for await (const name of new Bun.Glob("*-{cold,warm}.json").scan(directory)) {
  const row = await Bun.file(join(directory, name)).json();
  const { frames }: Trace = row.trace;
  const target = { empty: "welcome", chat: "answer", graph: "scene", file: "note" }[
    row.view as string
  ];
  assert(target);
  const fonts = row.resources.filter((r: { path: string }) => r.path.endsWith(".ttf"));
  if (row.fault !== "denied" && row.fault !== "fail-css") {
    assert(fonts.length > 0);
    for (const font of fonts) {
      assert.equal(font.status, row.fault === "fail-font" ? 503 : 200);
      assert.equal(font.transfer === 0, row.cache === "warm" && row.fault !== "fail-font");
    }
  }
  if (row.cache === "warm" && row.fault.startsWith("fail-")) {
    const recovered = await Bun.file(join(directory, row.name + "-recovered.json")).json();
    assert.equal(recovered.style, "flex");
    if (row.fault === "fail-data") assert(recovered.body.includes("Twenty trees"));
    if (row.fault === "fail-font")
      assert(recovered.faces.answer.some((f: { isCustomFont: boolean }) => f.isCustomFont));
  }
  results.push({
    cache: row.cache,
    scenario: row.name.slice(row.name.indexOf("-") + 1).replace(/-\d+-(cold|warm)$/, ""),
    focused: row.focused,
    flash: new Set(frames.map((f) => f.background).filter(Boolean)).size > 1,
    rewrap: new Set(frames.map((f) => f.text.answer?.lines).filter(Boolean)).size > 1,
    cls: row.score,
    fcp: Object.fromEntries(row.paints)["first-contentful-paint"],
    content: frames.find((f) => f.boxes[target])?.t,
    hit: row.usable,
  });
}
console.log("cache scenario focused flashes rewraps CLS FCP content hit (n:median/p95/max)");
for (const cache of ["cold", "warm"]) {
  const rows = results.filter((r) => r.cache === cache);
  assert.equal(rows.length, 144);
  for (const scenario of [...new Set(rows.map((r) => r.scenario))].sort().concat("all")) {
    const group = rows.filter((r) => scenario === "all" || r.scenario === scenario);
    if (scenario !== "all") assert.equal(group.length, 12);
    const count = (key: "focused" | "flash" | "rewrap") => group.filter((r) => r[key]).length;
    const stats = (key: "cls" | "fcp" | "content" | "hit") => {
      const values = group
        .map((r) => r[key])
        .filter((value): value is number => Number.isFinite(value))
        .sort((a, b) => a - b);
      return (
        values.length +
        ":" +
        [0.5, 0.95, 1]
          .map(
            (q) => values[Math.ceil(q * values.length) - 1]?.toFixed(key === "cls" ? 3 : 1) ?? "-",
          )
          .join("/")
      );
    };
    console.log(
      cache,
      scenario,
      count("focused"),
      count("flash"),
      count("rewrap"),
      stats("cls"),
      stats("fcp"),
      stats("content"),
      stats("hit"),
    );
  }
}

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { flattenPaint, toFlatSvg } from "../src/flatten.js";
import { toStatic } from "../src/render.js";
import { DIAGRAM_PALETTE, type DiagramTheme } from "../src/skin.js";
import { calloutsSpec } from "./fixtures/callouts.js";
import { originGroup } from "./fixtures/origin-group.js";

// Preserve nesting and paint order, but ignore attribute order and the static
// renderer's token stylesheet and grammar hint. Resolve only the reference
// drawing's paint attributes, independently of the exporter's flattener.
function drawing(svg: string, referenceTheme?: DiagramTheme) {
  const events: unknown[] = [];
  let content = "";
  new HTMLRewriter()
    .on("*", {
      element(element) {
        const tag = element.tagName;
        if (tag === "style") return;
        const attrs = Object.fromEntries(element.attributes);
        if (referenceTheme) {
          if (tag === "svg") delete attrs["data-grammar"];
          for (const key of ["fill", "stroke", "color"]) {
            const role = /^var\(--bk-([a-z0-9-]+)\)$/.exec(attrs[key] ?? "")?.[1];
            if (role) attrs[key] = DIAGRAM_PALETTE[referenceTheme][role]!;
          }
        }
        events.push({ tag, attrs });
        element.onEndTag(() => {
          events.push(`/${tag}`);
        });
      },
    })
    .on("text, title, desc", {
      text(chunk) {
        content += chunk.text;
        if (chunk.lastInTextNode) {
          events.push(content);
          content = "";
        }
      },
    })
    .transform(svg);
  return events;
}

// One independently known visible label per drawing also catches omissions
// shared by both serializers, including labels outside the node list.
const examples = {
  architecture: "WORD",
  "architecture-containment": "HOMECOMING",
  dependency: "2 IN",
  er: "→ voyage_id",
  flowchart: "Safe route?",
  gantt: "PREPARATION",
  sequence: "Scheria by July 29",
  "state-machine": "WAIT",
  swimlane: "HANDOFF",
  timeline: "2026-07-29",
  tree: "Welcome",
  "positional/flywheel": "Crew ledger",
  "positional/funnel": "80 signals",
  "positional/layer-stack": "L4",
  "positional/loop": "LESSONS",
  "positional/pyramid": "Home",
  "positional/quadrant": "IMPACT",
  "positional/venn": "READY",
};

function compareDrawing(name: string, source: string, label: string) {
  test(`flattened ${name} preserves the static drawing`, async () => {
    for (const theme of ["light", "dark", "print"] as const) {
      const flat = toFlatSvg(source, theme);
      const reference = await toStatic(source, { theme });
      expect(flat, `${theme} label`).toContain(`>${label}</text>`);
      expect(flat).not.toContain("var(");
      expect(flat).toContain(`background-color:${DIAGRAM_PALETTE[theme]["diagram-bg"]}`);
      expect(drawing(flat), `${theme} drawing`).toEqual(drawing(reference, theme));
    }
  });
}
for (const [name, label] of Object.entries(examples)) {
  const file = new URL(
    `../skills/diagram/references/examples/${name}.diagram.yaml`,
    import.meta.url,
  );
  compareDrawing(name, readFileSync(file, "utf8"), label);
}
compareDrawing("callouts", JSON.stringify(calloutsSpec), "PREPARE PROVISIONS");
compareDrawing("origin", JSON.stringify(originGroup), "The raft");

test("flat SVG preserves negative bounds and escapes authored text without resolving it", () => {
  const spec = structuredClone(originGroup);
  spec.title = 'Raft "A" & <crew>';
  spec.desc = "Crew's var(--bk-diagram-bg) & var(--bk-diagram-text)";
  spec.nodes[0]!.label = "A & <B>";
  const svg = toFlatSvg(JSON.stringify(spec), "light");
  const title = "Raft &quot;A&quot; &amp; &lt;crew&gt;";
  const desc = "Crew&apos;s var&#40;--bk-diagram-bg) &amp; var&#40;--bk-diagram-text)";
  expect(svg).toContain('role="img"');
  expect(svg).toContain(`aria-label="${title}"`);
  expect(svg).toContain(`aria-description="${desc}"`);
  expect(svg).toContain(`<title>${title}</title>`);
  expect(svg).toContain(`<desc>${desc}</desc>`);
  expect(svg).toContain(">A &amp; &lt;B&gt;</text>");
  expect(svg).toContain('viewBox="-29 -36 208 132"');
  expect(svg).toContain('width="208"');
  expect(svg).toContain('height="132"');
});

test("opaque sRGB ramps weight every channel and preserve fractional values", () => {
  for (const [percent, expected] of [
    [25, "rgb(73, 110, 142.5)"],
    [50, "rgb(50, 92, 113)"],
    [75, "rgb(27, 74, 83.5)"],
    [100, "rgb(4, 56, 54)"],
  ] as const) {
    expect(flattenPaint(`color-mix(in srgb, #043836 ${percent}%, #6080ac)`, "dark")).toBe(expected);
  }
  expect(() => flattenPaint("var(--other)", "print")).toThrow("could not be flattened");
});

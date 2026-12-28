import { afterEach, expect, spyOn, test } from "bun:test";
import {
  defaultContentRendererRegistry,
  registerContentRenderers,
} from "@schlessera/brain-ui-sdk/client";
import { mermaidContentPack } from "../src/content-renderers/mermaid.js";
import { preRenderBrowserFences } from "../src/lib/content-renderer-share.js";

afterEach(() => defaultContentRendererRegistry.reset());

test("browser-only share dispatch uses the matching bundled pack and print theme", async () => {
  const calls: string[] = [];
  let serverCalls = 0;
  registerContentRenderers({
    renderers: [
      {
        languages: ["voyage"],
        extensions: [],
        needsBrowser: true,
        Component: () => null,
        async toStatic(source, { theme }) {
          calls.push(`${theme}:${source}`);
          return `<figure>${source}</figure>`;
        },
      },
      {
        languages: ["server-voyage"],
        extensions: [],
        needsBrowser: false,
        Component: () => null,
        async toStatic() {
          serverCalls++;
          throw Error("Server-safe packs belong to the later static step");
        },
      },
    ],
  });
  const input =
    "Before.\n\n```voyage\nReturn to Ithaca\n```\n\n```server-voyage\nKeep me\n```\n\n````md\n```voyage\nQuoted\n```\n````\n\n```voyage\nUnfinished";
  const output = await preRenderBrowserFences(input);
  expect(calls, "BROWSER_SHARE_DISPATCHES_NON_MERMAID_PACK").toEqual(["print:Return to Ithaca"]);
  expect(serverCalls, "SERVER_SAFE_PACK_NOT_RUN_IN_BROWSER_PREFLIGHT").toBe(0);
  expect(output).toContain("<figure>Return to Ithaca</figure>");
  expect(output).toContain("```server-voyage\nKeep me\n```");
  expect(output).toContain("```voyage\nQuoted\n```");
  expect(output).toContain("```voyage\nUnfinished");
});

test("a static failure retains exact source and reports a lint finding", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  registerContentRenderers({
    renderers: [
      {
        languages: ["voyage"],
        extensions: [],
        needsBrowser: true,
        Component: () => null,
        async toStatic(source) {
          if (source === "Return to Ithaca") return "<figure>Ithaca</figure>";
          throw Error("The raft is incomplete");
        },
      },
    ],
  });
  const source = "  ~~~voyage\n  The raft\n  ~~~";
  try {
    expect(await preRenderBrowserFences(source), "STATIC_FAILURE_RETAINS_SOURCE").toBe(source);
    const prefix = "```voyage\nReturn to Ithaca\n```\n\n";
    expect(
      await preRenderBrowserFences(prefix + source),
      "STATIC_FAILURE_IS_LOCAL_TO_ONE_FENCE",
    ).toBe("\n<figure>Ithaca</figure>\n\n" + source);
    const lint = { language: "voyage", reason: "static rendering failed; source retained" };
    expect(warning.mock.calls).toEqual([
      ["Content renderer share lint", { ...lint, offset: 0 }],
      ["Content renderer share lint", { ...lint, offset: prefix.length }],
    ]);
  } finally {
    warning.mockRestore();
  }
});

test("the inline limit counts UTF-8 bytes and keeps an oversized rendered fence as code", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  registerContentRenderers({
    renderers: [
      {
        languages: ["voyage"],
        extensions: [],
        needsBrowser: true,
        Component: () => null,
        async toStatic() {
          return `<figure>${"舟".repeat(170_000)}</figure>`;
        },
      },
    ],
  });
  const source = "```voyage\nReturn to Ithaca\n```";
  try {
    expect(await preRenderBrowserFences(source), "INLINE_RENDERER_BUDGET_COUNTS_BYTES").toBe(
      source,
    );
    expect(warning).toHaveBeenCalledWith(
      "Content renderer share lint",
      expect.objectContaining({ reason: "inline byte budget exceeded; source retained" }),
    );
  } finally {
    warning.mockRestore();
  }
});

test("the cumulative share budget keeps one diagram as source when both fit separately", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  // Control the size at the browser renderer boundary. Each SVG is just over 255 kB.
  const padding = "舟".repeat(85_000);
  const svg = (source: string) => `<svg><title>${source}</title><desc>${padding}</desc></svg>`;
  const render = spyOn(mermaidContentPack.renderers[0]!, "toStatic").mockImplementation(
    async (source) => svg(source),
  );
  const first = "```mermaid\nTroy --> Delos\n```\n";
  const second = "~~~mmd\nDelos --> Ithaca\n~~~";
  const prefix = "Departure\n\n";
  try {
    const departure = await preRenderBrowserFences(first);
    const arrival = await preRenderBrowserFences(second);
    expect(departure === `\n${svg("Troy --> Delos")}\n`, "FIRST_DIAGRAM_FITS").toBe(true);
    expect(arrival === `\n${svg("Delos --> Ithaca")}\n`, "SECOND_DIAGRAM_FITS").toBe(true);
    expect(warning).not.toHaveBeenCalled();

    const output = await preRenderBrowserFences(prefix + first + "\nReturn\n\n" + second);
    expect(output.match(/<svg>/g), "SHARE_COUNTS_COMBINED_DIAGRAM_BYTES").toHaveLength(1);
    expect(
      output === prefix + first + "\nReturn\n\n" + arrival,
      "OVER_BUDGET_SOURCE_RETAINED",
    ).toBe(true);
    expect(warning.mock.calls).toEqual([
      [
        "Content renderer share lint",
        {
          language: "mermaid",
          offset: prefix.length,
          reason: "inline byte budget exceeded; source retained",
        },
      ],
    ]);
  } finally {
    render.mockRestore();
    warning.mockRestore();
  }
});

test("sharing preserves list indentation, fence boundaries and surrounding Markdown", async () => {
  const render = spyOn(mermaidContentPack.renderers[0]!, "toStatic").mockImplementation(
    async (source) => source && "<svg>\n<g>\r\n</g>\n</svg>",
  );
  const list = "- Voyage\n  ~~~mmd\n  Troy --> Ithaca\n  ~~~\n- Return\n";
  const long = "   ````mermaid\ngraph TD\n```\nTroy --> Ithaca\n   `````\n";
  const code = "    ```mermaid\n    Ithaca\n    ```\n";
  const empty = "```mermaid\n```";
  try {
    const output = await preRenderBrowserFences(list + long + code + empty);
    expect(
      render.mock.calls.map(([source]) => source),
      "SHARE_ONLY_CLOSED_FENCES",
    ).toEqual(["  Troy --> Ithaca", "graph TD\n```\nTroy --> Ithaca", ""]);
    expect(output, "SHARE_INLINES_EACH_FITTING_DIAGRAM_ON_ONE_LINE").toBe(
      "- Voyage\n\n  <svg> <g> </g> </svg>\n- Return\n\n   <svg> <g> </g> </svg>\n" + code + empty,
    );
  } finally {
    render.mockRestore();
  }
});

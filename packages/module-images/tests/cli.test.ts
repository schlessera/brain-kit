// `brain image` end to end with `fetch` stubbed (#586): what the command
// decides, what it actually sends, and what it reports. Nothing leaves the
// process — the OpenAI key is a placeholder and every request is captured.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { inflateSync } from "node:zlib";
import { join } from "path";
import { buildTaxonomy } from "@schlessera/brain/module";

import { imageCommand } from "../src/cli";
import { configSchema } from "../src/module";
import { pngChunks } from "../src/png";
import { jpeg, png, rgbaMask, webp } from "./image-bytes";

const SUNBURST = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";
const PNG_B64 = Buffer.from("fake-png-bytes").toString("base64");

let root: string;
let out: string[];
let calls: { url: string; init: RequestInit }[];
const saved = {
  openai: process.env.OPENAI_API_KEY,
  gemini: process.env.GEMINI_API_KEY,
  log: console.log,
  error: console.error,
  fetch: globalThis.fetch,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brain-image-cli-"));
  mkdirSync(join(root, "photos"));
  process.env.OPENAI_API_KEY = "placeholder-never-sent";
  delete process.env.GEMINI_API_KEY;
  out = [];
  console.log = (line: string) => void out.push(line);
  console.error = (line: string) => void out.push(line);
  calls = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(() => {
  console.log = saved.log;
  console.error = saved.error;
  globalThis.fetch = saved.fetch;
  for (const [name, value] of [
    ["OPENAI_API_KEY", saved.openai],
    ["GEMINI_API_KEY", saved.gemini],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const house = png(16, 16);
const houseMask = rgbaMask(16, 16, (x) => x < 4);

function writeHouse() {
  writeFileSync(join(root, "photos", "house.png"), house);
}

function writeMask() {
  writeFileSync(join(root, "photos", "mask.png"), houseMask);
}

const run = (argv: string[], config: Record<string, unknown> = {}, json = true) =>
  imageCommand.run(argv, {
    root,
    json,
    config: configSchema.parse(config),
    taxonomy: buildTaxonomy({}),
  } as never);

/** The last JSON document printed. */
const report = () => JSON.parse(out[out.length - 1]);
const sentJson = () => JSON.parse(calls[0].init.body as string);

const human = (argv: string[]) => run(argv, {}, false);
const readOutput = (name: string) => readFileSync(join(root, name), "utf8");

describe("brain image — command arguments", () => {
  test("a missing value names its flag and never consumes the next option", async () => {
    for (const flags of [["--ref"], ["--model", "--dry-run"], ["--out", "--transparent"]]) {
      out = [];
      expect(await run(["Ithaca", ...flags])).toBe(1);
      expect(out).toEqual([`${flags[0]} requires a value`]);
    }
    expect(calls).toHaveLength(0);
  });

  test("blank prompts show usage without sending a request", async () => {
    for (const argv of [[], ["   ", "--dry-run"]]) {
      out = [];
      expect(await run(argv)).toBe(1);
      expect(out).toEqual(['Usage: brain image "<prompt>" [flags] — see `brain image --help`']);
    }
    expect(calls).toHaveLength(0);
  });

  test("positional words survive interleaved flags and only six enter the filename", async () => {
    expect(
      await run(["  The ship", "--text-in-image", "of Ithaca,", "--json", "at dawn again!  "], {
        imagesDir: "voyage",
      }),
    ).toBe(0);
    expect(sentJson().prompt).toBe("The ship of Ithaca, at dawn again!");
    expect(report().output).toMatch(/^voyage\/the-ship-of-ithaca-at-dawn-\d{4}-\d{2}-\d{2}\.png$/);
    expect(readOutput(report().output)).toBe("fake-png-bytes");
    expect(await run(["!!!", "--dry-run"])).toBe(0);
    expect(report().output).toMatch(/^assets\/images\/image-\d{4}-\d{2}-\d{2}\.png$/);
    expect(existsSync(join(root, "assets"))).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("a missing reference, mask or markup names the input before sending", async () => {
    for (const flag of ["--ref", "--mask", "--markup"]) {
      out = [];
      expect(await run(["Ithaca", flag, "photos/missing.png"])).toBe(1);
      expect(out).toEqual(["No such file: photos/missing.png"]);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("brain image — default and explicit model", () => {
  test("with only an OpenAI key, an unpinned request sends Sunburst and reports Sunburst", async () => {
    expect(await run(["a heat pump", "--out", "a.png"])).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toEndWith("/images/generations");
    expect(calls[0].init.method).toBe("POST");
    expect(sentJson()).toEqual({
      model: SUNBURST,
      prompt: "a heat pump",
      quality: "max",
      complexity: "high",
    });
    expect(report()).toEqual({
      output: "a.png",
      outputs: ["a.png"],
      model: SUNBURST,
      provider: "openai",
      costUsd: null,
      costIsEstimate: true,
      bytes: 14,
      reason: expect.stringContaining("default image model"),
      note: null,
      renamed: null,
      interactionId: null,
      grounding: null,
    });
    expect(readOutput("a.png")).toBe("fake-png-bytes");
  });

  test("--model Flare with transparency, webp and max quality reaches the payload unchanged", async () => {
    const code = await run([
      "a logo",
      "--model",
      FLARE,
      "--transparent",
      "--format",
      "webp",
      "--quality",
      "max",
      "--out",
      "logo.webp",
    ]);
    expect(code).toBe(0);
    expect(sentJson()).toMatchObject({
      model: FLARE,
      background: "transparent",
      output_format: "webp",
      quality: "max",
    });
    expect(report().model).toBe(FLARE);
  });

  test("a masked, transparent edit goes to Sunburst over multipart with background and xhigh", async () => {
    writeHouse();
    writeMask();
    const code = await run([
      "replace the sky",
      "--ref",
      "photos/house.png",
      "--mask",
      "photos/mask.png",
      "--transparent",
      "--quality",
      "xhigh",
      "--out",
      "edit.png",
    ]);
    expect(code).toBe(0);
    expect(calls[0].url).toEndWith("/images/edits");
    const form = calls[0].init.body as FormData;
    expect(form.get("model")).toBe(SUNBURST);
    expect(form.get("background")).toBe("transparent");
    expect(form.get("quality")).toBe("xhigh");
    expect(form.get("mask")).toBeInstanceOf(Blob);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe("POST");
    expect(form.get("prompt")).toBe("replace the sky");
    expect(form.get("output_format")).toBe("png");
    expect(form.getAll("image[]")).toHaveLength(1);
    for (const [field, name, bytes] of [
      ["image[]", "house.png", house],
      ["mask", "mask.png", houseMask],
    ] as const) {
      const file = form.get(field) as File;
      expect(file.name).toBe(name);
      expect(file.type).toBe("image/png");
      expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([...bytes]);
    }
  });

  test("a configured Flare preference holds for a transparent request", async () => {
    expect(
      await run(["a logo", "--transparent", "--out", "l.png"], { preferredModels: [FLARE] }),
    ).toBe(0);
    expect(sentJson()).toMatchObject({ model: FLARE, background: "transparent" });
  });
});

describe("brain image — refused before the provider is called", () => {
  for (const retired of ["gpt-image-2", "gpt-image-1.5"]) {
    test(`--model ${retired} gets a migration error`, async () => {
      expect(await run(["x", "--model", retired])).toBe(1);
      expect(calls).toHaveLength(0);
      const said = out.join("\n");
      expect(said).toMatch(/retired/);
      expect(said).toContain(SUNBURST);
      expect(said).toContain(FLARE);
    });

    for (const key of ["preferredModels", "disabledModels"]) {
      test(`${retired} in ${key} gets a migration error naming the key`, async () => {
        expect(await run(["x"], { [key]: [retired] })).toBe(1);
        expect(calls).toHaveLength(0);
        expect(out.join("\n")).toContain(key);
      });
    }
  }

  test("a transparent JPEG", async () => {
    expect(await run(["x", "--transparent", "--format", "jpeg"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out.join("\n")).toMatch(/alpha/);
  });

  test("an unknown quality", async () => {
    expect(await run(["x", "--quality", "ultra"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out).toEqual([
      '--quality must be one of low, medium, high, xhigh, max, auto (got "ultra")',
    ]);
  });

  test("an unknown format", async () => {
    expect(await run(["x", "--format", "tiff"])).toBe(1);
    expect(out).toEqual(['--format must be one of png, jpeg, webp, gif, svg (got "tiff")']);
    expect(calls).toHaveLength(0);
  });

  test("an off-grid custom size", async () => {
    expect(await run(["x", "--size", "1234x768"])).toBe(1);
    expect(out[0]).toContain("No available model takes an exact 1234x768");
    expect(calls).toHaveLength(0);
  });

  for (const size of ["big", "1024x", "1024x768px"]) {
    test(`a size that is not WIDTHxHEIGHT (${size})`, async () => {
      expect(await run(["x", "--size", size])).toBe(1);
      expect(calls).toHaveLength(0);
      expect(out.join("\n")).toContain("WIDTHxHEIGHT");
    });
  }

  test("OpenAI disabled entirely leaves transparency impossible, not rerouted", async () => {
    const openai = [
      "gpt-image-2.6-sunburst",
      "gpt-image-2.6-flare",
      "gpt-image-2.5-sunburst",
      "gpt-image-2.5-flare",
    ];
    expect(await run(["x", "--transparent"], { disabledModels: openai })).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("brain image — what it reports without spending", () => {
  test("a dry run names Sunburst and an unknown cost, in the same envelope", async () => {
    expect(await run(["x", "--dry-run", "--transparent"])).toBe(0);
    expect(calls).toHaveLength(0);
    const r = report();
    expect(r).toEqual({
      status: "dry-run",
      model: SUNBURST,
      provider: "openai",
      estimatedCostUsd: null,
      grounding: null,
      output: expect.stringMatching(/^assets\/images\/x-\d{4}-\d{2}-\d{2}\.png$/),
      reason: expect.stringContaining(`${SUNBURST} does, on png or webp`),
    });
    expect(existsSync(join(root, "assets"))).toBe(false);
  });

  test("human estimates explain known, unpriced and special formats without writing", async () => {
    for (const [flags, price] of [
      [["--aspect", "1:1"], "~$0.211"],
      [[], "cost unknown — pass --size or --aspect (and a quality other than auto) to price it"],
      [["--format", "gif"], "cost unknown — OpenAI publishes no per-frame token count for GIF"],
      [["--format", "svg"], "cost unknown — SVG authoring is billed at a rate not published here"],
    ] as const) {
      out = [];
      expect(await human(["Ithaca", "--out", "plan", "--dry-run", ...flags])).toBe(0);
      expect(out).toEqual([
        expect.stringContaining(`Would use openai/${SUNBURST} — the default image model`),
        `Would write plan (${price})`,
      ]);
    }
    expect(calls).toHaveLength(0);
    expect(existsSync(join(root, "plan"))).toBe(false);
  });

  test("the human model list shows prices or explains an empty list", async () => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    expect(await human(["models"])).toBe(0);
    expect(out).toContainEqual(
      expect.stringMatching(
        /^gpt-image-2\.6-sunburst\s+cost unknown\/image\s+OpenAI's most capable image model/,
      ),
    );
    expect(out).toContainEqual(expect.stringMatching(/^gemini-nano-banana-3\s+~\$0\.034\/image/));
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    out = [];
    expect(await human(["models"])).toBe(0);
    expect(out).toEqual(["No image models available — set OPENAI_API_KEY or GEMINI_API_KEY."]);
    expect(calls).toHaveLength(0);
  });

  test("a dry run with a stated quality and size is priced by the 2.5 calculator", async () => {
    expect(await run(["x", "--dry-run", "--quality", "low", "--size", "1024x1024"])).toBe(0);
    expect(calls).toHaveLength(0);
    // 196 output tokens at $30/M: the guide's own worked example.
    expect(report().estimatedCostUsd).toBeCloseTo(0.00588, 10);

    out.length = 0;
    expect(
      await run(["x", "--dry-run", "--model", FLARE, "--quality", "max", "--aspect", "3:2"]),
    ).toBe(0);
    // 3:2 at 1K becomes 1248x832: 96 on the long edge, 64 on the short, 4667 tokens.
    expect(report()).toMatchObject({ model: FLARE });
    expect(report().estimatedCostUsd).toBeCloseTo(0.14001, 10);
  });

  test("a dry run with auto quality or no size stays unpriced", async () => {
    for (const argv of [["--quality", "auto", "--size", "1024x1024"], ["--quality", "high"], []]) {
      out.length = 0;
      expect(await run(["x", "--dry-run", ...argv])).toBe(0);
      expect(report().estimatedCostUsd).toBeNull();
    }
    expect(calls).toHaveLength(0);
  });

  test("`models` lists the 2.6 and 2.5 models with no borrowed price, and no retired model", async () => {
    expect(await run(["models"])).toBe(0);
    const rows = report().models as { model: string; approxCostUsd1K: number | null }[];
    expect(rows.map((r) => r.model)).toEqual([
      SUNBURST,
      FLARE,
      "gpt-image-2.5-sunburst",
      "gpt-image-2.5-flare",
    ]);
    for (const r of rows)
      expect(r).toMatchObject({
        provider: "openai",
        approxCostUsd1K: null,
        summary: expect.stringMatching(/\S/),
      });
    expect(calls).toHaveLength(0);
  });
});

describe("brain image — keys withheld from an agent worker (#1666)", () => {
  test("with no image key, each withheld provider is named and nothing is sent", async () => {
    delete process.env.OPENAI_API_KEY;
    const previous = process.env.BRAIN_WITHHELD_KEYS;
    process.env.BRAIN_WITHHELD_KEYS = "GEMINI_API_KEY,OPENAI_API_KEY";
    try {
      expect(await run(["a harbour at dawn", "--out", "h.png"])).toBe(1);
      expect(calls).toHaveLength(0);
      expect(out.join("\n"), "IMAGE_NAMES_WITHHELD_PROVIDERS").toBe(
        [
          "openai image unavailable: the host withholds OPENAI_API_KEY from agent workers [provider_unavailable provider=openai capability=image key=OPENAI_API_KEY degraded_to=none]",
          "gemini image unavailable: the host withholds GEMINI_API_KEY from agent workers [provider_unavailable provider=gemini capability=image key=GEMINI_API_KEY degraded_to=none]",
        ].join("\n"),
      );
    } finally {
      if (previous === undefined) delete process.env.BRAIN_WITHHELD_KEYS;
      else process.env.BRAIN_WITHHELD_KEYS = previous;
    }
  });

  test("a pinned provider whose key is withheld is named while another provider stays available", async () => {
    const previous = process.env.BRAIN_WITHHELD_KEYS;
    process.env.BRAIN_WITHHELD_KEYS = "GEMINI_API_KEY";
    try {
      expect(await run(["a harbour at dawn", "--provider", "gemini", "--out", "h.png"])).toBe(1);
      expect(calls).toHaveLength(0);
      expect(out.join("\n"), "IMAGE_NAMES_PINNED_WITHHELD_PROVIDER").toContain(
        "[provider_unavailable provider=gemini capability=image key=GEMINI_API_KEY degraded_to=none]",
      );
    } finally {
      if (previous === undefined) delete process.env.BRAIN_WITHHELD_KEYS;
      else process.env.BRAIN_WITHHELD_KEYS = previous;
    }
  });

  test("a keyless brain outside a worker keeps its ordinary refusal", async () => {
    delete process.env.OPENAI_API_KEY;
    expect(await run(["a harbour at dawn", "--out", "h.png"])).toBe(1);
    expect(out.join("\n")).toStartWith("No image provider is configured.");
  });
});

// GPT Image 2.6 (#3782): the default model, and the highest quality and
// complexity unless the request states otherwise.
describe("brain image — GPT Image 2.6 defaults (#3782)", () => {
  const SUNBURST_26 = "gpt-image-2.6-sunburst";
  const FLARE_26 = "gpt-image-2.6-flare";
  const SUNBURST_25 = "gpt-image-2.5-sunburst";
  const FLARE_25 = "gpt-image-2.5-flare";

  test("an unpinned generation sends 2.6 Sunburst at max quality and high complexity", async () => {
    expect(await run(["a heat pump", "--out", "a.png"])).toBe(0);
    expect(calls).toHaveLength(1);
    expect(sentJson(), "IMAGE_26_DEFAULTS_GENERATION").toMatchObject({
      model: SUNBURST_26,
      quality: "max",
      complexity: "high",
    });
    expect(report()).toMatchObject({ model: SUNBURST_26 });
  });

  test("an unpinned edit carries the same defaults over multipart", async () => {
    writeHouse();
    expect(await run(["repaint the door", "--ref", "photos/house.png", "--out", "e.png"])).toBe(0);
    expect(calls[0].url).toEndWith("/images/edits");
    const form = calls[0].init.body as FormData;
    expect(form.get("model")).toBe(SUNBURST_26);
    expect(form.get("quality"), "IMAGE_26_DEFAULTS_EDIT").toBe("max");
    expect(form.get("complexity")).toBe("high");
  });

  test("an explicit quality and complexity are sent as given, auto included", async () => {
    expect(
      await run([
        "x",
        "--model",
        FLARE_26,
        "--quality",
        "low",
        "--complexity",
        "medium",
        "--out",
        "x.png",
      ]),
    ).toBe(0);
    expect(sentJson()).toMatchObject({ model: FLARE_26, quality: "low", complexity: "medium" });
    calls.length = 0;
    expect(await run(["x", "--quality", "auto", "--out", "y.png"])).toBe(0);
    expect(sentJson().quality).toBe("auto");
  });

  for (const model of [SUNBURST_25, FLARE_25]) {
    test(`${model} stays selectable, defaults to max and never receives complexity`, async () => {
      expect(await run(["x", "--model", model, "--out", "x.png"])).toBe(0);
      const body = sentJson();
      expect(body).toMatchObject({ model, quality: "max" });
      expect(body, "IMAGE_25_NO_COMPLEXITY").not.toHaveProperty("complexity");
    });

    test(`--complexity on ${model} refuses before any request`, async () => {
      expect(await run(["x", "--model", model, "--complexity", "low"])).toBe(1);
      expect(calls, "IMAGE_COMPLEXITY_GUARD").toHaveLength(0);
      expect(out.join("\n")).toContain(SUNBURST_26);
    });
  }

  test("--complexity on Gemini refuses before any request", async () => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    expect(await run(["x", "--provider", "gemini", "--complexity", "high"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out.join("\n")).toMatch(/complexity/);
  });

  test("an unknown complexity refuses before routing", async () => {
    expect(await run(["x", "--complexity", "max"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out).toEqual(['--complexity must be one of low, medium, high (got "max")']);
  });

  test("a dry run prices the defaulted max quality", async () => {
    expect(await run(["x", "--dry-run", "--aspect", "1:1"])).toBe(0);
    expect(calls).toHaveLength(0);
    // 1:1 at 1K is 1024x1024: 96 tokens a side at max, 7024 tokens at $30/M.
    expect(report()).toMatchObject({ model: SUNBURST_26 });
    expect(report().estimatedCostUsd, "IMAGE_26_DRY_RUN_MAX").toBeCloseTo(0.21072, 10);
  });

  test("`models` lists the 2.6 pair first, then the 2.5 pair", async () => {
    expect(await run(["models"])).toBe(0);
    expect((report().models as { model: string }[]).map((r) => r.model)).toEqual([
      SUNBURST_26,
      FLARE_26,
      SUNBURST_25,
      FLARE_25,
    ]);
  });

  test("the retired-model message names the 2.6 replacements", async () => {
    expect(await run(["x", "--model", "gpt-image-2"])).toBe(1);
    expect(out.join("\n")).toContain(SUNBURST_26);
    expect(out.join("\n")).toContain(FLARE_26);
  });
});

describe("brain image — the default quality falls back a tier (#3984)", () => {
  const usage = { output_tokens: 2000, input_tokens_details: { text_tokens: 20, image_tokens: 0 } };

  /** OpenAI rejecting the quality `rejections` times, then answering with usage. */
  function rejectQuality(rejections: number) {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (calls.length <= rejections) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported quality tier",
              type: "invalid_request_error",
              param: "quality",
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }], usage }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  }

  test("a fallback reports the usual envelope, the effective tier and the successful call's cost", async () => {
    rejectQuality(1);
    expect(await run(["x", "--aspect", "1:1", "--out", "a.png"])).toBe(0);
    expect(calls.map((c) => JSON.parse(c.init.body as string).quality)).toEqual(["max", "xhigh"]);
    const r = report();
    expect(r).toMatchObject({
      provider: "openai",
      model: "gpt-image-2.6-sunburst",
      costIsEstimate: true,
    });
    expect(r.note, "IMAGE_QUALITY_FALLBACK_NOTE").toBe(
      "OpenAI rejected the default quality max; generated at xhigh",
    );
    // 20 text tokens at $5/M plus 2000 output tokens at $30/M.
    expect(r.costUsd).toBeCloseTo(0.0601, 10);
  });

  test("human fallback output names both rejected tiers and the saved image", async () => {
    rejectQuality(2);
    expect(await human(["Ithaca", "--out", "harbour.png"])).toBe(0);
    expect(calls.map((c) => JSON.parse(c.init.body as string))).toEqual(
      ["max", "xhigh", "high"].map((quality) => ({
        model: SUNBURST,
        prompt: "Ithaca",
        quality,
        complexity: "high",
      })),
    );
    expect(out).toEqual([
      `Wrote harbour.png via openai/${SUNBURST} (~$0.060)`,
      expect.stringContaining("default image model"),
      "  model said: OpenAI rejected the default quality max, then xhigh; generated at high",
    ]);
    expect(readOutput("harbour.png")).toBe("fake-png-bytes");
  });

  test("a fallback without usage leaves the cost unknown", async () => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return calls.length === 1
        ? new Response(JSON.stringify({ error: { message: "no", param: "quality" } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          })
        : new Response(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }), {
            headers: { "Content-Type": "application/json" },
          });
    }) as typeof fetch;
    expect(await run(["x", "--aspect", "1:1", "--out", "a.png"])).toBe(0);
    expect(report()).toMatchObject({ costUsd: null });
  });

  test("an explicit quality is not stepped down and the command fails", async () => {
    rejectQuality(1);
    expect(await run(["x", "--quality", "max", "--out", "a.png"])).toBe(1);
    expect(calls, "IMAGE_QUALITY_EXPLICIT_KEPT").toHaveLength(1);
    expect(out.join("\n")).toContain("Unsupported quality tier");
  });

  test("a dry run still estimates the default max, without a request", async () => {
    rejectQuality(3);
    expect(await run(["x", "--dry-run", "--aspect", "1:1"])).toBe(0);
    expect(calls).toHaveLength(0);
    expect(report().estimatedCostUsd).toBeCloseTo(0.21072, 10);
  });
});

describe("brain image — animated GIF on GPT Image 2.6 (#3783)", () => {
  const SUNBURST_25 = "gpt-image-2.5-sunburst";

  test("--format gif sends the GIF fields and the 2.6 defaults, and writes a .gif", async () => {
    expect(
      await run([
        "a waving flag",
        "--format",
        "gif",
        "--frames",
        "12",
        "--frame-duration",
        "150",
        "--out",
        "flag.gif",
      ]),
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toEndWith("/images/generations");
    expect(sentJson(), "IMAGE_GIF_GENERATION").toMatchObject({
      model: SUNBURST,
      output_format: "gif",
      frame_count: 12,
      frame_duration_ms: 150,
      quality: "max",
      complexity: "high",
    });
    expect(report().output).toBe("flag.gif");
    expect(report().renamed).toBeNull();
  });

  test("the default output path ends in .gif", async () => {
    expect(await run(["a waving flag", "--format", "gif"])).toBe(0);
    expect(report().output).toEndWith(".gif");
  });

  test("omitted frame flags leave the API's own defaults in charge", async () => {
    expect(await run(["a waving flag", "--format", "gif", "--out", "flag.gif"])).toBe(0);
    const body = sentJson();
    expect(body.output_format).toBe("gif");
    expect(body, "IMAGE_GIF_NO_FRAME_DEFAULTS").not.toHaveProperty("frame_count");
    expect(body).not.toHaveProperty("frame_duration_ms");
  });

  test("a GIF edit with --ref carries the same fields over multipart", async () => {
    writeHouse();
    expect(
      await run([
        "make the door swing",
        "--ref",
        "photos/house.png",
        "--format",
        "gif",
        "--frames",
        "12",
        "--frame-duration",
        "150",
        "--out",
        "door.gif",
      ]),
    ).toBe(0);
    expect(calls[0].url).toEndWith("/images/edits");
    const form = calls[0].init.body as FormData;
    expect(form.get("model")).toBe(SUNBURST);
    expect(form.get("output_format"), "IMAGE_GIF_EDIT").toBe("gif");
    expect(form.get("frame_count")).toBe("12");
    expect(form.get("frame_duration_ms")).toBe("150");
    expect(form.get("quality")).toBe("max");
    expect(form.get("complexity")).toBe("high");
  });

  test("GIF accepts both inclusive frame and duration limits", async () => {
    for (const [frames, duration] of [
      [2, 2000],
      [16, 20],
    ]) {
      calls = [];
      expect(
        await run([
          "Ithaca",
          "--format",
          "gif",
          "--frames",
          String(frames),
          "--frame-duration",
          String(duration),
          "--out",
          "ship.gif",
        ]),
      ).toBe(0);
      expect(calls).toHaveLength(1);
      expect(sentJson()).toMatchObject({ frame_count: frames, frame_duration_ms: duration });
      expect(readOutput("ship.gif")).toBe("fake-png-bytes");
    }
  });

  const outOfRange: [string, string[], string][] = [
    ["--frames 1", ["--frames", "1"], "2 to 16"],
    ["--frames 17", ["--frames", "17"], "2 to 16"],
    ["--frames 4.5", ["--frames", "4.5"], "2 to 16"],
    ["--frames 2e0", ["--frames", "2e0"], "2 to 16"],
    ["--frame-duration 19", ["--frame-duration", "19"], "20 to 2000"],
    ["--frame-duration 10", ["--frame-duration", "10"], "20 to 2000"],
    ["--frame-duration 2001", ["--frame-duration", "2001"], "20 to 2000"],
  ];
  for (const [label, flags, range] of outOfRange) {
    test(`${label} refuses with zero requests and names the range`, async () => {
      expect(await run(["x", "--format", "gif", ...flags])).toBe(1);
      expect(calls, "IMAGE_GIF_FRAME_RANGE").toHaveLength(0);
      expect(out).toEqual([`${flags[0]} must be a whole number from ${range} (got "${flags[1]}")`]);
    });
  }

  for (const flags of [
    ["--frames", "9"],
    ["--frame-duration", "200"],
  ]) {
    test(`${flags[0]} without --format gif refuses with zero requests`, async () => {
      expect(await run(["x", ...flags])).toBe(1);
      expect(calls).toHaveLength(0);
      expect(out).toEqual([`${flags[0]} applies to animated GIFs only; add --format gif`]);
    });
  }

  test("GIF with --mask refuses before any request", async () => {
    writeHouse();
    writeMask();
    expect(
      await run(["x", "--format", "gif", "--ref", "photos/house.png", "--mask", "photos/mask.png"]),
    ).toBe(1);
    expect(calls, "IMAGE_GIF_MASK").toHaveLength(0);
    expect(out.join("\n")).toMatch(/GIF.*mask/i);
  });

  test("GIF with --transparent refuses before any request", async () => {
    expect(await run(["x", "--format", "gif", "--transparent"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out.join("\n")).toMatch(/GIF.*transparen/i);
  });

  test("GIF on a 2.5 model refuses and names the 2.6 models", async () => {
    expect(await run(["x", "--format", "gif", "--model", SUNBURST_25])).toBe(1);
    expect(calls, "IMAGE_GIF_MODEL").toHaveLength(0);
    expect(out.join("\n")).toContain(SUNBURST);
  });

  test("GIF on Gemini refuses before any request", async () => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    expect(await run(["x", "--format", "gif", "--provider", "gemini"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out.join("\n")).toMatch(/GIF/);
  });

  test("a GIF dry run reports its cost as unknown", async () => {
    expect(await run(["x", "--format", "gif", "--aspect", "1:1", "--dry-run"])).toBe(0);
    expect(calls).toHaveLength(0);
    expect(report().model).toBe(SUNBURST);
    expect(report().output).toEndWith(".gif");
    expect(report().estimatedCostUsd, "IMAGE_GIF_DRY_RUN").toBeNull();
  });

  test("a refusal for missing GIF preview access names it and is not retryable", async () => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          error: {
            message: "This organization does not have access to output_format gif for this model.",
            type: "invalid_request_error",
          },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    expect(await run(["x", "--format", "gif", "--out", "x.gif"])).toBe(1);
    expect(calls).toHaveLength(1);
    expect(existsSync(join(root, "x.gif"))).toBe(false);
    const said = out.join("\n");
    expect(said, "IMAGE_GIF_ACCESS_HINT").toContain("GIF preview access");
    expect(said).not.toContain("worth retrying");
    expect(said).not.toContain("region not supported");
  });
});

describe("brain image — static SVG on GPT Image 2.6 (#3784)", () => {
  const SUNBURST_25 = "gpt-image-2.5-sunburst";
  const CLEAN_SVG =
    '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">' +
    '<defs><linearGradient id="g"><stop offset="0" stop-color="#c33"/></linearGradient><path id="p" d="M0 0h10"/></defs>' +
    '<rect width="10" height="10" fill="url(#g)"/><use href="#p"/><use xlink:href="#p"/><text x="1" y="5">Ithaca</text></svg>';
  const serve = (svg: string, extra: Record<string, unknown> = {}) => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(svg).toString("base64") }], ...extra }),
        {
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as typeof fetch;
  };

  test("--format svg sends output_format svg on a generation and writes the XML to a .svg", async () => {
    serve(CLEAN_SVG);
    expect(await run(["a sailing ship", "--format", "svg", "--out", "ship.svg"])).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toEndWith("/images/generations");
    const body = sentJson();
    expect(body, "IMAGE_SVG_GENERATION").toMatchObject({
      model: SUNBURST,
      output_format: "svg",
      quality: "max",
      complexity: "high",
    });
    expect(body).not.toHaveProperty("n");
    expect(body).not.toHaveProperty("svg");
    expect(report().output).toBe("ship.svg");
    expect(report().renamed).toBeNull();
    expect(readFileSync(join(root, "ship.svg"), "utf8"), "IMAGE_SVG_WRITTEN").toBe(CLEAN_SVG);
  });

  test("the default output path ends in .svg", async () => {
    serve(CLEAN_SVG);
    expect(await run(["a sailing ship", "--format", "svg"])).toBe(0);
    expect(report().output).toEndWith(".svg");
  });

  const refused: [string, string[]][] = [
    ["--ref", ["--ref", "photos/house.png"]],
    ["--mask", ["--ref", "photos/house.png", "--mask", "photos/mask.png"]],
    ["--transparent", ["--transparent"]],
    [`--model ${SUNBURST_25}`, ["--model", SUNBURST_25]],
  ];
  for (const [label, flags] of refused) {
    test(`SVG with ${label} refuses before any request`, async () => {
      if (flags.includes("--ref")) writeHouse();
      if (flags.includes("--mask")) writeMask();
      expect(await run(["x", "--format", "svg", ...flags])).toBe(1);
      expect(calls, "IMAGE_SVG_REFUSED").toHaveLength(0);
      expect(out.join("\n")).toMatch(/SVG/);
    });
  }

  test("SVG on a Gemini model that makes none refuses before any request", async () => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    expect(await run(["x", "--format", "svg", "--model", "gemini-3.1-flash-image"])).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out.join("\n")).toMatch(/SVG/);
  });

  const active: [string, string][] = [
    ["a script element", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ["an event handler", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect/></svg>'],
    [
      "an event handler on a child",
      "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect\nonclick ='x()'/></svg>",
    ],
    [
      "a foreignObject",
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>',
    ],
    [
      "an external href",
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://example.com/"><rect/></a></svg>',
    ],
    [
      "an external xlink:href",
      '<svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="https://example.com/x.png"/></svg>',
    ],
    [
      // A PNG, JPEG or WebP raster layer is admitted since #5784; an embedded
      // SVG, which could carry anything, is not.
      "an embedded SVG image",
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,AAAA"/></svg>',
    ],
    [
      "a javascript: link",
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect/></a></svg>',
    ],
    [
      "an external url()",
      '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://example.com/p.svg#g)"/></svg>',
    ],
    [
      "a stylesheet import",
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://example.com/a.css";</style></svg>',
    ],
    [
      "an entity declaration",
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&x;</svg>',
    ],
    ["something that is not SVG", "<html><body>hi</body></html>"],
  ];
  for (const [label, svg] of active) {
    test(`an SVG with ${label} is refused and nothing is written`, async () => {
      serve(svg);
      expect(await run(["x", "--format", "svg", "--out", "bad.svg"])).toBe(1);
      expect(calls).toHaveLength(1);
      expect(existsSync(join(root, "bad.svg")), "IMAGE_SVG_ACTIVE_CONTENT").toBe(false);
      expect(out.join("\n")).toMatch(/SVG/);
    });
  }

  test("an SVG's cost is unknown when its authoring tokens cannot be priced", async () => {
    serve(CLEAN_SVG, {
      usage: { output_tokens: 100, input_tokens_details: { text_tokens: 10, image_tokens: 0 } },
      svg_usage: { input_tokens: 500, output_tokens: 2000 },
    });
    expect(await run(["x", "--format", "svg", "--out", "x.svg"])).toBe(0);
    expect(report().costUsd, "IMAGE_SVG_COST").toBeNull();
  });

  test("an SVG dry run reports its cost as unknown", async () => {
    expect(await run(["x", "--format", "svg", "--aspect", "1:1", "--dry-run"])).toBe(0);
    expect(calls).toHaveLength(0);
    expect(report().output).toEndWith(".svg");
    expect(report().estimatedCostUsd).toBeNull();
  });
});

describe("brain image — markup-guided edits (#3785)", () => {
  const put = (name: string, data: Uint8Array) => writeFileSync(join(root, "photos", name), data);
  const edit = (...flags: string[]) => run(["circle the ship", ...flags, "--out", "edit.png"]);

  test("--ref with --markup posts a markup part to /images/edits on the default model, with no mask", async () => {
    put("ithaca.png", png(1024, 768, { colorType: 2 }));
    put("notes.png", png(1024, 768));
    expect(await edit("--ref", "photos/ithaca.png", "--markup", "photos/notes.png")).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toEndWith("/images/edits");
    const form = calls[0].init.body as FormData;
    expect(form.get("model")).toBe(SUNBURST);
    const markup = form.get("markup");
    expect(markup, "IMAGE_MARKUP_PART").toBeInstanceOf(Blob);
    expect([...new Uint8Array(await (markup as Blob).arrayBuffer())]).toEqual([...png(1024, 768)]);
    expect((markup as Blob).type).toBe("image/png");
    expect(form.get("mask")).toBeNull();
    expect(form.getAll("image[]")).toHaveLength(1);
    expect(report().reason).toMatch(/markup/);
    const base = form.get("image[]") as File;
    expect(base.name).toBe("ithaca.png");
    const sentBase: Uint8Array = new Uint8Array(await base.arrayBuffer());
    expect(sentBase).toEqual(png(1024, 768, { colorType: 2 }));
  });

  test("a GPT Image 2.5 model takes markup too", async () => {
    put("ithaca.png", png(64, 64));
    put("notes.png", png(64, 64));
    expect(
      await edit(
        "--ref",
        "photos/ithaca.png",
        "--markup",
        "photos/notes.png",
        "--model",
        "gpt-image-2.5-flare",
      ),
    ).toBe(0);
    expect((calls[0].init.body as FormData).get("model")).toBe("gpt-image-2.5-flare");
  });

  test("a palette PNG with a tRNS chunk counts as transparent", async () => {
    put("ithaca.png", png(64, 64));
    put("notes.png", png(64, 64, { colorType: 3, trns: true }));
    expect(await edit("--ref", "photos/ithaca.png", "--markup", "photos/notes.png")).toBe(0);
  });

  test("the size of a JPEG --ref is read after its EXIF orientation", async () => {
    // Stored 768 wide and 1024 high, rotated 90° to display as 1024x768.
    put("ithaca.jpg", jpeg(768, 1024, 6));
    put("notes.png", png(1024, 768));
    expect(await edit("--ref", "photos/ithaca.jpg", "--markup", "photos/notes.png")).toBe(0);
    expect(calls).toHaveLength(1);
  });

  test("a WebP --ref's size is read from its header", async () => {
    put("ithaca.webp", webp(800, 600));
    put("notes.png", png(800, 600));
    expect(await edit("--ref", "photos/ithaca.webp", "--markup", "photos/notes.png")).toBe(0);
  });

  const refused: [string, () => void, string[], RegExp][] = [
    ["no --ref", () => put("notes.png", png(64, 64)), ["--markup", "photos/notes.png"], /--ref/],
    [
      "--mask",
      () => (put("ithaca.png", png(64, 64)), put("notes.png", png(64, 64))),
      ["--ref", "photos/ithaca.png", "--mask", "photos/mask.png", "--markup", "photos/notes.png"],
      /exclusive/,
    ],
    [
      "a JPEG named .png",
      () => (put("ithaca.png", png(64, 64)), put("notes.png", jpeg(64, 64))),
      ["--ref", "photos/ithaca.png", "--markup", "photos/notes.png"],
      /not a PNG/,
    ],
    [
      "a flattened PNG with no alpha",
      () => (put("ithaca.png", png(64, 64)), put("notes.png", png(64, 64, { colorType: 2 }))),
      ["--ref", "photos/ithaca.png", "--markup", "photos/notes.png"],
      /alpha/,
    ],
    [
      "mismatched dimensions",
      () => (put("ithaca.png", png(1024, 768)), put("notes.png", png(1024, 1024))),
      ["--ref", "photos/ithaca.png", "--markup", "photos/notes.png"],
      /1024x1024 but .*1024x768/,
    ],
    [
      "a JPEG --ref whose orientation swaps its edges",
      () => (put("ithaca.jpg", jpeg(1024, 768, 8)), put("notes.png", png(1024, 768))),
      ["--ref", "photos/ithaca.jpg", "--markup", "photos/notes.png"],
      /1024x768 but .*768x1024/,
    ],
    [
      "a first --ref past the pixel limit",
      () => (put("ithaca.png", png(4097, 4096)), put("notes.png", png(4097, 4096))),
      ["--ref", "photos/ithaca.png", "--markup", "photos/notes.png"],
      /16,777,216/,
    ],
    [
      "an unreadable first --ref",
      () => (put("ithaca.png", new Uint8Array([1, 2, 3])), put("notes.png", png(64, 64))),
      ["--ref", "photos/ithaca.png", "--markup", "photos/notes.png"],
      /Cannot read/,
    ],
  ];
  for (const [label, setup, flags, said] of refused) {
    test(`markup with ${label} refuses before any request`, async () => {
      if (flags.includes("--mask")) writeMask();
      setup();
      expect(await edit(...flags)).toBe(1);
      expect(calls, "IMAGE_MARKUP_REFUSED").toHaveLength(0);
      expect(out.join("\n")).toMatch(said);
    });
  }

  test("markup on a Gemini model without it refuses before any request", async () => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    put("ithaca.png", png(64, 64));
    put("notes.png", png(64, 64));
    expect(
      await edit(
        "--ref",
        "photos/ithaca.png",
        "--markup",
        "photos/notes.png",
        "--model",
        "gemini-3.1-flash-image",
      ),
    ).toBe(1);
    expect(calls, "IMAGE_MARKUP_GEMINI").toHaveLength(0);
    expect(out.join("\n")).toMatch(/markup/i);
  });

  test("a dry run checks the markup layer too", async () => {
    put("ithaca.png", png(64, 64));
    put("notes.png", png(32, 32));
    expect(
      await edit("--ref", "photos/ithaca.png", "--markup", "photos/notes.png", "--dry-run"),
    ).toBe(1);
    expect(out.join("\n")).toMatch(/must match/);
  });
});

describe("brain image — Nano Banana 3 is the default (#5779)", () => {
  const NB3 = "gemini-nano-banana-3";
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const body = String(url).endsWith("/interactions")
        ? {
            steps: [
              {
                type: "model_output",
                content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
              },
            ],
          }
        : { data: [{ b64_json: PNG_B64 }] };
      return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });

  test("an unpinned request with both keys goes to Nano Banana 3 and writes a PNG", async () => {
    expect(await run(["the Ithaca harbour at dawn"])).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toEndWith("/v1beta/interactions");
    expect(sentJson()).toMatchObject({
      model: NB3,
      response_format: { type: "image", mime_type: "image/png" },
    });
    const r = report();
    expect(r).toMatchObject({ model: NB3, provider: "gemini", costUsd: 0.0336 });
    expect(r.output).toEndWith(".png");
    expect(existsSync(join(root, r.output))).toBe(true);
  });

  test("--transparent stays on Nano Banana 3 and sends background transparent (#5780)", async () => {
    expect(await run(["the Ithaca crest", "--transparent", "--out", "crest.png"])).toBe(0);
    expect(sentJson()).toMatchObject({
      model: NB3,
      response_format: { mime_type: "image/png", background: "transparent" },
    });
    expect(report()).toMatchObject({ model: NB3, output: "crest.png" });
  });

  test("a dry run prices it per resolution bucket", async () => {
    for (const [resolution, usd] of [
      ["1K", 0.0336],
      ["2K", 0.0504],
      ["4K", 0.113],
    ] as const) {
      expect(await run(["x", "--resolution", resolution, "--dry-run"])).toBe(0);
      expect(report()).toMatchObject({ model: NB3, estimatedCostUsd: usd });
    }
    expect(calls).toHaveLength(0);
  });

  test("8K and 1:8 dry-run on Nano Banana 3 at the 8K price (#5781)", async () => {
    expect(await run(["x", "--resolution", "8K", "--aspect", "1:8", "--dry-run"])).toBe(0);
    expect(report()).toMatchObject({ model: NB3, estimatedCostUsd: 0.3402 });
  });

  test("an unknown or lower-case bucket is refused before routing (#5781)", async () => {
    for (const resolution of ["3K", "8k"]) {
      out = [];
      expect(await run(["x", "--resolution", resolution, "--dry-run"])).toBe(1);
      expect(out.join("\n")).toBe(
        `--resolution must be one of 512px, 1K, 2K, 4K, 8K (got "${resolution}")`,
      );
    }
    expect(calls).toHaveLength(0);
  });

  test("brain image models lists it with its 1K price", async () => {
    expect(await run(["models"])).toBe(0);
    expect(report().models).toContainEqual(
      expect.objectContaining({ model: NB3, provider: "gemini", approxCostUsd1K: 0.0336 }),
    );
  });

  test("a stated --quality goes to OpenAI rather than being dropped on Gemini", async () => {
    expect(await run(["x", "--quality", "high", "--out", "q.png"])).toBe(0);
    expect(sentJson()).toMatchObject({ model: SUNBURST, quality: "high" });
    expect(await run(["x", "--quality", "high", "--model", NB3])).toBe(1);
    expect(out.join("\n")).toContain("--quality is an OpenAI GPT Image setting");
  });
});

const LAYERED_FONT = Buffer.from([0x77, 0x4f, 0x46, 0x32, 9, 9]).toString("base64");
const LAYERED_SVG = (extra = "") =>
  '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">' +
  "<defs><style>@import url('https://fonts.googleapis.com/css2?family=Montserrat:wght@800');" +
  ".t { font-family: 'Montserrat', sans-serif; }</style></defs>" +
  `<g id="layer-title"><text class="t">ITHACA HARBOUR</text></g>${extra}</svg>`;
/** Answers the Interactions call with `answer` and Google Fonts with a tiny WOFF2. */
function serveLayered(answer: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url.startsWith("https://fonts.googleapis.com/")) {
      return new Response(
        "@font-face { font-family: 'Montserrat'; src: url(https://fonts.gstatic.com/l/font?kit=k) format('woff2'); }",
      );
    }
    if (url.startsWith("https://fonts.gstatic.com/")) {
      return new Response(Buffer.from(LAYERED_FONT, "base64"));
    }
    return new Response(JSON.stringify(answer), {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}
const layeredAnswer = (svg: string) => ({
  steps: [
    { type: "processing_call", content: [{ type: "text", text: "print('layering')" }] },
    { type: "processing_result", content: [{ type: "text", text: "ok" }] },
    {
      type: "model_output",
      content: [
        { type: "image", data: Buffer.from(svg).toString("base64"), mime_type: "image/svg+xml" },
      ],
    },
    { type: "thought", content: [{ type: "text", text: "checking" }] },
    { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
  ],
  usage: { total_input_tokens: 26, total_output_tokens: 5396, total_thought_tokens: 4489 },
});

describe("brain image — hard masks on Nano Banana 3 (#5786)", () => {
  const NB3 = "gemini-nano-banana-3";
  // Only the conversion cases need a mixed mask with all five row filters.
  let maskBytes: Uint8Array | undefined;
  const mixed = () => (maskBytes ??= rgbaMask(512, 512, (x) => x < 64));

  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    writeFileSync(join(root, "photos", "ithaca.png"), png(512, 512));
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const body = String(url).endsWith("/interactions")
        ? {
            steps: [
              {
                type: "model_output",
                content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
              },
            ],
          }
        : { data: [{ b64_json: PNG_B64 }] };
      return new Response(JSON.stringify(body), {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });
  const masked = (...flags: string[]) =>
    run([
      "a red sun",
      "--ref",
      "photos/ithaca.png",
      "--mask",
      "photos/ithaca-mask.png",
      "--out",
      "e.png",
      ...flags,
    ]);

  test("with both keys, --ref and --mask go to Nano Banana 3 with the base_image and mask annotations", async () => {
    writeFileSync(join(root, "photos", "ithaca-mask.png"), mixed());
    expect(await masked()).toBe(0);
    expect(calls[0].url).toEndWith("/interactions");
    const body = sentJson();
    expect(body.model, "IMAGE_MASK_NB3").toBe(NB3);
    expect(body.input).toHaveLength(3);
    expect(body.input[0].data).toBe(Buffer.from(png(512, 512)).toString("base64"));
    expect(body.input[2]).toEqual({ type: "text", text: "a red sun" });
    const mask = Buffer.from(body.input[1].data, "base64");
    expect([mask.readUInt32BE(16), mask.readUInt32BE(20), mask[24], mask[25]]).toEqual([
      512, 512, 8, 0,
    ]);
    const compressed = pngChunks(mask)
      .filter((c) => c.type === "IDAT")
      .map((c) => c.data);
    // Each unfiltered scanline starts with 0. Only the first 64 pixels are editable.
    const expected = Buffer.alloc(513 * 512);
    for (let y = 0; y < 512; y++) expected.fill(255, 513 * y + 1, 513 * y + 65);
    expect(inflateSync(Buffer.concat(compressed)).equals(expected)).toBe(true);
    expect(body.input[0].annotations).toEqual([
      { type: "image_metadata", reference_type: "base_image" },
    ]);
    expect(body.input[1]).toMatchObject({
      mime_type: "image/png",
      annotations: [{ type: "image_metadata", reference_type: "mask" }],
    });
  });

  test("pinned to GPT Image 2.6 Sunburst, the mask is sent unconverted, as before", async () => {
    const mask = mixed();
    writeFileSync(join(root, "photos", "ithaca-mask.png"), mask);
    expect(await masked("--model", SUNBURST)).toBe(0);
    expect(calls[0].url).toEndWith("/images/edits");
    const sent = (calls[0].init.body as FormData).get("mask") as Blob;
    const sentMask: Uint8Array = new Uint8Array(await sent.arrayBuffer());
    expect(sentMask, "IMAGE_MASK_OPENAI_UNCONVERTED").toEqual(mask);
  });

  const invalidMasks: [string, () => void, RegExp][] = [
    [
      "a JPEG mask",
      () => writeFileSync(join(root, "photos", "ithaca-mask.png"), jpeg(512, 512)),
      /not a PNG/,
    ],
    [
      "a mask of another size",
      () =>
        writeFileSync(
          join(root, "photos", "ithaca-mask.png"),
          rgbaMask(512, 256, () => true),
        ),
      /must match the first --ref exactly/,
    ],
    [
      "a mask with nothing to edit",
      () =>
        writeFileSync(
          join(root, "photos", "ithaca-mask.png"),
          rgbaMask(512, 512, () => false),
        ),
      /no fully transparent pixel/,
    ],
  ];
  for (const [label, arrange, why] of invalidMasks) {
    for (const model of [undefined, SUNBURST, NB3]) {
      test(`${label} on ${model ?? "the default route"} is refused before any request`, async () => {
        arrange();
        const code = await masked(...(model ? ["--model", model] : []));
        expect(calls, `IMAGE_MASK_REFUSED_${label}`).toHaveLength(0);
        expect(code).toBe(1);
        expect(out.join("\n")).toMatch(why);
        expect(out.join("\n")).not.toContain("Pin an OpenAI");
      });
    }
  }

  test("a base below 512x512 can use OpenAI only with a valid matching mask", async () => {
    writeFileSync(join(root, "photos/ithaca.png"), png(256, 256));
    writeFileSync(join(root, "photos/ithaca-mask.png"), mixed());
    expect(await masked()).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out[0]).toContain("must match the first --ref exactly");

    const valid = rgbaMask(256, 256, (x) => x < 32);
    writeFileSync(join(root, "photos/ithaca-mask.png"), valid);
    out = [];
    expect(await masked("--model", NB3)).toBe(1);
    expect(calls).toHaveLength(0);
    expect(out[0]).toMatch(/between 512x512 and 2048x2048/);
    expect(await masked()).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toEndWith("/images/edits");
    const form = calls[0].init.body as FormData;
    expect(form.get("model")).toBe(SUNBURST);
    const sent = form.get("mask") as Blob;
    const bytes: Uint8Array = new Uint8Array(await sent.arrayBuffer());
    expect(bytes).toEqual(valid);
  });
});

describe("brain image — markup on Nano Banana 3 (#5787)", () => {
  const NB3 = "gemini-nano-banana-3";
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    writeFileSync(join(root, "photos", "ithaca.png"), png(64, 64, { colorType: 2 }));
    writeFileSync(join(root, "photos", "notes.png"), png(64, 64));
    writeFileSync(join(root, "photos", "crew.png"), png(32, 32, { colorType: 2 }));
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
  });

  test("with both keys, --ref and --markup go to Nano Banana 3: the image, the overlay, then the instruction", async () => {
    expect(
      await run([
        "recolour the circled sun blue",
        "--ref",
        "photos/ithaca.png",
        "--markup",
        "photos/notes.png",
        "--ref",
        "photos/crew.png",
        "--out",
        "e.png",
      ]),
    ).toBe(0);
    const body = sentJson();
    expect(body.model, "IMAGE_MARKUP_NB3").toBe(NB3);
    const parts = body.input as { type: string; data?: string; text?: string }[];
    expect(
      parts.map((p) => p.type),
      "IMAGE_MARKUP_ORDER",
    ).toEqual(["image", "image", "text", "image"]);
    expect(parts[0].data).toBe(Buffer.from(png(64, 64, { colorType: 2 })).toString("base64"));
    expect(parts[1].data).toBe(Buffer.from(png(64, 64)).toString("base64"));
    expect(parts[2].text).toStartWith("Image 2 is a transparent annotation layer");
    expect(parts[2].text).toEndWith("recolour the circled sun blue");
    expect(parts[3].data).toBe(Buffer.from(png(32, 32, { colorType: 2 })).toString("base64"));
  });

  test("the markup checks still refuse before any request on Nano Banana 3", async () => {
    writeFileSync(join(root, "photos", "notes.png"), png(32, 32));
    expect(
      await run([
        "x",
        "--ref",
        "photos/ithaca.png",
        "--markup",
        "photos/notes.png",
        "--model",
        NB3,
      ]),
    ).toBe(1);
    expect(calls, "IMAGE_MARKUP_NB3_CHECKED").toHaveLength(0);
    expect(out.join("\n")).toMatch(/must match the first --ref/);
  });
});

describe("brain image upscale (#5785)", () => {
  const NB3 = "gemini-nano-banana-3";
  let returned = 1;
  let mime: string;
  beforeEach(() => {
    returned = 1;
    mime = "image/png";
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    writeFileSync(join(root, "photos", "ithaca.png"), png(1024, 1024));
    writeFileSync(join(root, "photos", "loom.jpg"), jpeg(800, 600));
    writeFileSync(join(root, "photos", "crew.png"), png(512, 512));
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: Array.from({ length: returned }, (_, i) => ({
                type: "image",
                data: Buffer.from(`upscaled-${i}`).toString("base64"),
                mime_type: mime,
              })),
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
  });

  test("fourteen inputs are accepted, a fifteenth is refused before loading", async () => {
    const names = Array.from({ length: 14 }, (_, i) => `photos/ship-${i}`);
    const args = names.flatMap((stem) => ["--ref", stem + ".png"]);
    for (const stem of names) writeFileSync(join(root, stem + ".png"), png(512, 512));
    expect(await run(["upscale", ...args, "--dry-run"])).toBe(0);
    expect(report().outputs).toEqual(names.map((stem) => stem + "-2k.png"));
    expect(report().estimatedCostUsd).toBeCloseTo(0.72912, 10);
    out = [];
    expect(await run(["upscale", ...args, "--ref", "missing.png"])).toBe(1);
    expect(out).toEqual(["brain image upscale takes 1 to 14 --ref images; got 15."]);
    expect(calls).toHaveLength(0);
  });

  test("every upscale input is checked before paying, including the last", async () => {
    const args = ["upscale", "--ref", "photos/ithaca.png", "--ref", "photos/last.png"];
    expect(await run(args)).toBe(1);
    expect(out).toEqual(["No such file: photos/last.png"]);
    writeFileSync(join(root, "photos/last.png"), png(15, 100));
    // A real request also has a provider check. A dry run must catch this on its own.
    for (const flags of [["--dry-run"], []]) {
      out = [];
      expect(await run([...args, ...flags])).toBe(1);
      expect(out).toEqual(["last.png is 15x100; upscale takes 16 to 16,384 px a side."]);
    }
    expect(calls).toHaveLength(0);
    expect(existsSync(join(root, "photos/ithaca-2k.png"))).toBe(false);
  });

  test("human upscale preview and write agree on tier, price and normalized name", async () => {
    const args = ["upscale", "--ref", join(root, "photos/ithaca.png"), "--resolution", "4K"];
    expect(await human([...args, "--dry-run"])).toBe(0);
    expect(out).toEqual([
      `Would upscale with ${NB3} to 4K — upscale: only ${NB3} upscales`,
      "Would write photos/ithaca-4k.png (at most ~$0.115)",
    ]);
    expect(calls).toHaveLength(0);
    expect(existsSync(join(root, "photos/ithaca-4k.png"))).toBe(false);
    out = [];
    expect(await human(args)).toBe(0);
    expect(out).toEqual([
      `Wrote photos/ithaca-4k.png via gemini/${NB3} (~$0.115)`,
      `  upscale: only ${NB3} upscales`,
    ]);
    expect(calls).toHaveLength(1);
    expect(readOutput("photos/ithaca-4k.png")).toBe("upscaled-0");
  });

  test("one --ref to 4K sends one image block, the upscale task and 4K, and writes it beside the image", async () => {
    expect(await run(["upscale", "--ref", "photos/ithaca.png", "--resolution", "4K"])).toBe(0);
    expect(calls).toHaveLength(1);
    const body = sentJson();
    expect(calls[0].url).toEndWith("/v1beta/interactions");
    expect(calls[0].init.method).toBe("POST");
    expect(body, "IMAGE_UPSCALE_REQUEST").toEqual({
      input: [
        {
          type: "image",
          mime_type: "image/png",
          data: Buffer.from(png(1024, 1024)).toString("base64"),
        },
      ],
      store: false,
      model: NB3,
      generation_config: { image_config: { task: "upscale" } },
      response_format: { type: "image", mime_type: "image/png", image_size: "4K" },
    });
    expect(report(), "IMAGE_UPSCALE_OUTPUT").toEqual({
      output: "photos/ithaca-4k.png",
      outputs: ["photos/ithaca-4k.png"],
      model: NB3,
      provider: "gemini",
      costUsd: 0.11508,
      costIsEstimate: true,
      bytes: 10,
      reason: `upscale: only ${NB3} upscales`,
      note: null,
      renamed: null,
    });
    expect(readFileSync(join(root, "photos", "ithaca-4k.png"), "utf8")).toBe("upscaled-0");
  });

  test("three inputs write three outputs, in input order, each named after its image", async () => {
    returned = 3;
    expect(
      await run([
        "upscale",
        "--ref",
        "photos/ithaca.png",
        "--ref",
        "photos/loom.jpg",
        "--ref",
        "photos/crew.png",
      ]),
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(sentJson().input).toEqual([
      {
        type: "image",
        mime_type: "image/png",
        data: Buffer.from(png(1024, 1024)).toString("base64"),
      },
      {
        type: "image",
        mime_type: "image/jpeg",
        data: Buffer.from(jpeg(800, 600)).toString("base64"),
      },
      {
        type: "image",
        mime_type: "image/png",
        data: Buffer.from(png(512, 512)).toString("base64"),
      },
    ]);
    expect(sentJson().response_format.image_size).toBe("2K");
    expect(report()).toMatchObject({ output: "photos/ithaca-2k.png", costUsd: 0.15624 });
    expect(report().outputs, "IMAGE_UPSCALE_ORDER").toEqual([
      "photos/ithaca-2k.png",
      "photos/loom-2k.png",
      "photos/crew-2k.png",
    ]);
    expect(report().outputs.map(readOutput)).toEqual(["upscaled-0", "upscaled-1", "upscaled-2"]);
  });

  test("two inputs that would write one file are refused before any request", async () => {
    writeFileSync(join(root, "photos", "ithaca.jpg"), jpeg(1024, 1024));
    expect(await run(["upscale", "--ref", "photos/ithaca.png", "--ref", "photos/ithaca.jpg"])).toBe(
      1,
    );
    expect(calls, "IMAGE_UPSCALE_SAME_OUTPUT").toHaveLength(0);
    expect(out.join("\n")).toMatch(/would both be written to photos\/ithaca-2k\.png/);
    expect(
      await run(["upscale", "--ref", "photos/ithaca.png", "--ref", "./photos/ithaca.jpg"]),
    ).toBe(1);
    expect(calls, "IMAGE_UPSCALE_SAME_OUTPUT_SPELLED_APART").toHaveLength(0);
    expect(out.join("\n")).toMatch(/ithaca\.png and \.\/photos\/ithaca\.jpg would both be written/);
  });

  test("a directory alias cannot hide two upscales writing one file", async () => {
    symlinkSync("photos", join(root, "alias"), "dir");
    writeFileSync(join(root, "photos/ithaca.jpg"), jpeg(1024, 1024));
    returned = 2;
    const status = await run([
      "upscale",
      "--ref",
      "photos/ithaca.png",
      "--ref",
      "alias/ithaca.jpg",
    ]);
    expect(calls).toHaveLength(0);
    expect(status).toBe(1);
    expect(out[0]).toContain("would both be written to alias/ithaca-2k.png");
    expect(existsSync(join(root, "photos/ithaca-2k.png"))).toBe(false);
  });

  test("a derived upscale name cannot replace another input", async () => {
    const input = png(2048, 2048);
    writeFileSync(join(root, "photos/ithaca-2k.png"), input);
    returned = 2;
    const status = await run([
      "upscale",
      "--ref",
      "photos/ithaca.png",
      "--ref",
      "photos/ithaca-2k.png",
    ]);
    expect(readFileSync(join(root, "photos/ithaca-2k.png"))).toEqual(Buffer.from(input));
    expect(calls).toHaveLength(0);
    expect(status).toBe(1);
    expect(out[0]).toContain("would overwrite input photos/ithaca-2k.png");
  });

  test("upscale checks the corrected PNG name against the file a reference links to", async () => {
    symlinkSync("ithaca.png", join(root, "photos/link.png"));
    const status = await run(["upscale", "--ref", "photos/link.png", "--out", "photos/ithaca.jpg"]);
    expect(calls).toHaveLength(0);
    expect(status).toBe(1);
    expect(out[0]).toContain("would overwrite input photos/link.png");
    out = [];
    expect(await run(["upscale", "--ref", "photos/link.png", "--out", "big/ithaca.png"])).toBe(0);
    expect(readOutput("big/ithaca.png")).toBe("upscaled-0");
  });

  test("upscale refuses an explicit output link to its input before payment", async () => {
    symlinkSync("ithaca.png", join(root, "photos/link.png"));
    const status = await run(["upscale", "--ref", "photos/ithaca.png", "--out", "photos/link.png"]);
    expect(calls).toHaveLength(0);
    expect(status).toBe(1);
    expect(out[0]).toContain("would overwrite input photos/ithaca.png");
  });

  test("an unexpected upscale format cannot overwrite an input after payment", async () => {
    mime = "image/jpeg";
    const source = jpeg(1024, 1024);
    writeFileSync(join(root, "photos/ithaca-2k.jpeg"), source);
    returned = 3;
    const status = await run([
      "upscale",
      "--ref",
      "photos/crew.png",
      "--ref",
      "photos/ithaca.png",
      "--ref",
      "photos/ithaca-2k.jpeg",
    ]);
    expect(calls).toHaveLength(1);
    expect(status).toBe(1);
    expect(out[0]).toContain("would overwrite input photos/ithaca-2k.jpeg");
    expect(readFileSync(join(root, "photos/ithaca-2k.jpeg"))).toEqual(Buffer.from(source));
    expect(existsSync(join(root, "photos/crew-2k.jpeg"))).toBe(false);
  });

  for (const requested of ["big/ithaca", "big/ithaca.jpg"]) {
    test(`upscale reports and writes the PNG name for --out ${requested}`, async () => {
      const args = ["upscale", "--ref", "photos/ithaca.png", "--out", requested];
      const renamed = `${requested} → big/ithaca.png (model returned png)`;
      expect(await run(args)).toBe(0);
      expect(report()).toMatchObject({
        output: "big/ithaca.png",
        outputs: ["big/ithaca.png"],
        renamed,
      });
      expect(readOutput("big/ithaca.png")).toBe("upscaled-0");
      expect(existsSync(join(root, requested))).toBe(false);
      expect(await human(args)).toBe(0);
      expect(out.at(-1)).toBe(`  renamed: ${renamed}`);
      expect(await run([...args, "--dry-run"])).toBe(0);
      expect(report().outputs).toEqual(["big/ithaca.png"]);
      expect(calls).toHaveLength(2);
    });
  }

  test("a dry run reports the token-table price and the outputs, and sends nothing", async () => {
    expect(
      await run(["upscale", "--ref", "photos/ithaca.png", "--ref", "photos/crew.png", "--dry-run"]),
    ).toBe(0);
    expect(calls).toHaveLength(0);
    expect(report(), "IMAGE_UPSCALE_DRY_RUN").toEqual({
      provider: "gemini",
      reason: `upscale: only ${NB3} upscales`,
      estimatedCostUsd: 0.10416,
      status: "dry-run",
      model: NB3,
      outputs: ["photos/ithaca-2k.png", "photos/crew-2k.png"],
    });
    for (const file of report().outputs) expect(existsSync(join(root, file))).toBe(false);
  });

  test("--out names the one output; --scratch writes a draft", async () => {
    expect(await run(["upscale", "--ref", "photos/ithaca.png", "--out", "big/ithaca.png"])).toBe(0);
    expect(report().output).toBe("big/ithaca.png");
    expect(readOutput("big/ithaca.png")).toBe("upscaled-0");
    // Scratch must be gitignored before anything is written into it (#310).
    expect(Bun.spawnSync(["git", "-C", root, "init", "-q"]).exitCode).toBe(0);
    writeFileSync(join(root, ".gitignore"), ".brain/scratch/\n");
    expect(await run(["upscale", "--ref", "photos/ithaca.png", "--scratch"])).toBe(0);
    expect(report().output).toMatch(/^\.brain\/scratch\/ithaca-2k-\d{8}T\d{9}Z-[0-9a-f]{6}\.png$/);
    expect(readOutput(report().output)).toBe("upscaled-0");
    expect(calls).toHaveLength(2);
  });

  const refusals: [string, () => void, string[], RegExp][] = [
    [
      "--out with --scratch",
      () => {},
      ["--ref", "photos/ithaca.png", "--out", "ship.png", "--scratch"],
      /--out and --scratch are exclusive/,
    ],
    ["a prompt", () => {}, ["make it sharper", "--ref", "photos/ithaca.png"], /takes no prompt/],
    [
      "a 1K input to 8K",
      () => {},
      ["--ref", "photos/ithaca.png", "--resolution", "8K"],
      /upscale it to 2K first/,
    ],
    [
      "a 1:9 input",
      () => writeFileSync(join(root, "photos", "strip.png"), png(900, 100)),
      ["--ref", "photos/strip.png"],
      /between 1:8 and 8:1/,
    ],
    [
      "--aspect",
      () => {},
      ["--ref", "photos/ithaca.png", "--aspect", "16:9"],
      /--aspect does not apply to upscale/,
    ],
    [
      "--mask",
      () => {},
      ["--ref", "photos/ithaca.png", "--mask", "photos/mask.png"],
      /--mask does not apply/,
    ],
    [
      "1K",
      () => {},
      ["--ref", "photos/ithaca.png", "--resolution", "1K"],
      /must be one of 2K, 4K, 8K/,
    ],
    ["no --ref", () => {}, [], /takes 1 to 14 --ref images; got 0/],
    [
      "--out with two images",
      () => {},
      ["--ref", "photos/ithaca.png", "--ref", "photos/crew.png", "--out", "x.png"],
      /--out names one file/,
    ],
    [
      "no Gemini key",
      () => delete process.env.GEMINI_API_KEY,
      ["--ref", "photos/ithaca.png"],
      /needs gemini-nano-banana-3/,
    ],
  ];
  for (const [label, arrange, args, why] of refusals) {
    test(`${label} is refused before any request`, async () => {
      arrange();
      expect(await run(["upscale", ...args])).toBe(1);
      expect(calls, `IMAGE_UPSCALE_REFUSED_${label}`).toHaveLength(0);
      expect(out.join("\n")).toMatch(why);
    });
  }

  test("an answer with the wrong number of images writes nothing", async () => {
    returned = 1;
    expect(await run(["upscale", "--ref", "photos/ithaca.png", "--ref", "photos/crew.png"])).toBe(
      1,
    );
    expect(out.join("\n"), "IMAGE_UPSCALE_COUNT_MISMATCH").toMatch(
      /1 images for 2 inputs; nothing was written/,
    );
    expect(calls).toHaveLength(1);
    expect(existsSync(join(root, "photos", "crew-2k.png"))).toBe(false);
    expect(existsSync(join(root, "photos", "ithaca-2k.png"))).toBe(false);
  });
});

describe("brain image — --keep and --continue (#5788)", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          id: "v1_ithaca-turn-1",
          steps: [
            {
              type: "model_output",
              content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
  });

  test("--keep stores the answer and reports interactionId; without it, store is false and the ID null", async () => {
    expect(await run(["the Ithaca harbour", "--keep", "--out", "a.png"])).toBe(0);
    expect(sentJson().store).toBe(true);
    expect(report().interactionId, "IMAGE_KEEP_ID").toBe("v1_ithaca-turn-1");
    calls = [];
    expect(await run(["the Ithaca harbour", "--out", "b.png"])).toBe(0);
    expect(sentJson().store, "IMAGE_STORE_FALSE").toBe(false);
    expect(report().interactionId, "IMAGE_NO_ID").toBeNull();
  });

  test("keeping a continuation reports the new interaction and the next command", async () => {
    expect(
      await human(["Ithaca", "--continue", "v1_previous", "--keep", "--out", "ship.png"]),
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(sentJson()).toMatchObject({ store: true, previous_interaction_id: "v1_previous" });
    expect(out.at(-1)).toBe(
      "  kept at Google as interaction v1_ithaca-turn-1: continue it with --continue v1_ithaca-turn-1",
    );
    expect(readOutput("ship.png")).toBe("fake-png-bytes");
  });

  test("--continue abc sends previous_interaction_id abc", async () => {
    expect(await run(["now at dusk", "--continue", "abc", "--out", "c.png"])).toBe(0);
    expect(sentJson().previous_interaction_id, "IMAGE_CONTINUE_SENT").toBe("abc");
  });

  for (const [label, flags, why] of [
    [
      "an OpenAI pin",
      ["--model", SUNBURST],
      /--continue continues a Gemini interaction.*gpt-image-2\.6-sunburst is not/,
    ],
    ["--format svg", ["--format", "svg"], /A layered SVG is single-turn: drop --continue/],
  ] as const) {
    test(`--continue with ${label} is refused before any request`, async () => {
      expect(await run(["x", "--continue", "abc", ...flags])).toBe(1);
      expect(calls, `IMAGE_CONTINUE_REFUSED_${label}`).toHaveLength(0);
      expect(out.join("\n")).toMatch(why);
    });
  }
});

const SUGGESTIONS_HTML =
  '<style>.chip { display: inline-block; }</style><div class="container">' +
  '<a class="chip" href="https://www.google.com/search?q=Athens+weather&amp;client=app">Athens <b>weath</b>er</a>' +
  '<a class="chip" href="https://www.google.com/search?q=Athens+forecast">Athens <b>forecast</b></a></div>';
const groundedAnswer = (count: number | null) => ({
  steps: [
    {
      type: "google_search_call",
      arguments: { queries: ["Athens weather", "Athens forecast"] },
      search_type: "web_search",
    },
    { type: "google_search_result", result: [{ search_suggestions: SUGGESTIONS_HTML }] },
    { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
  ],
  usage: count === null ? {} : { grounding_tool_count: [{ type: "google_search", count }] },
});

describe("brain image — --search (#5789)", () => {
  let count: number | null;
  beforeEach(() => {
    count = 3;
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(groundedAnswer(count)), {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });

  test("human search reports preserve suggestions and distinguish one, many and unknown", async () => {
    for (const [searches, price] of [
      [1, " + up to $0.014 for 1 search"],
      [3, " + up to $0.042 for 3 searches"],
      [null, ", excluding Google Search grounding"],
    ] as const) {
      count = searches;
      out = [];
      expect(await human(["Ithaca", "--search", "--out", "weather.png"])).toBe(0);
      expect(out).toEqual([
        `Wrote weather.png via gemini/gemini-nano-banana-3 (~$0.034${price})`,
        expect.stringContaining("default image model"),
        "  Google Search: Athens weather — https://www.google.com/search?q=Athens+weather&client=app",
        "  Google Search: Athens forecast — https://www.google.com/search?q=Athens+forecast",
      ]);
    }
    expect(calls).toHaveLength(3);
  });

  test("zero reported searches cost zero and a dry run excludes future searches", async () => {
    count = 0;
    expect(await run(["Ithaca", "--search", "--out", "ship.png"])).toBe(0);
    expect(report().grounding).toMatchObject({ searches: 0, costUsd: { min: 0, max: 0 } });
    out = [];
    expect(await human(["Ithaca", "--search", "--dry-run", "--out", "later.png"])).toBe(0);
    expect(out[1]).toBe("Would write later.png (~$0.034, excluding Google Search grounding)");
    expect(calls).toHaveLength(1);
    expect(existsSync(join(root, "later.png"))).toBe(false);
  });

  test("--search on Nano Banana 3 sends the tool and reports the searches as a cost range", async () => {
    expect(await run(["Athens weather today as a poster", "--search", "--out", "w.png"])).toBe(0);
    expect(sentJson().tools).toEqual([
      { type: "google_search", search_types: ["web_search", "image_search"] },
    ]);
    const r = report();
    expect(r.grounding, "IMAGE_GROUNDING_REPORT").toMatchObject({
      queries: ["Athens weather", "Athens forecast"],
      suggestionsHtml: [SUGGESTIONS_HTML],
      searches: 3,
      costUsd: { min: 0 },
      suggestions: [{ query: "Athens weather" }, { query: "Athens forecast" }],
    });
    expect(r.grounding.costUsd.max).toBeCloseTo(0.042, 10);
  });

  test("an unreported search count leaves the grounding cost unknown, never zero", async () => {
    count = null;
    expect(await run(["x", "--search", "--out", "w.png"])).toBe(0);
    expect(report().grounding, "IMAGE_GROUNDING_UNKNOWN").toMatchObject({
      searches: null,
      costUsd: null,
    });
  });

  test("a dry run leaves the searches out of its price, and says so", async () => {
    expect(await run(["x", "--search", "--dry-run"])).toBe(0);
    expect(calls).toHaveLength(0);
    expect(report().grounding, "IMAGE_GROUNDING_DRY_RUN").toEqual({
      searches: null,
      costUsd: null,
    });
  });

  test("without --search there is no grounding and no tool", async () => {
    expect(await run(["x", "--out", "w.png"])).toBe(0);
    expect(sentJson()).not.toHaveProperty("tools");
    expect(report().grounding).toBeNull();
  });

  for (const [label, flags, why] of [
    [
      "Flash Lite",
      ["--model", "gemini-3.1-flash-lite-image"],
      /--search grounds a Gemini image.*gemini-3\.1-flash-lite-image does not/,
    ],
    ["--format svg", ["--format", "svg"], /A layered SVG takes no Google Search grounding/],
  ] as const) {
    test(`--search with ${label} is refused before any request`, async () => {
      expect(await run(["x", "--search", ...flags])).toBe(1);
      expect(calls, `IMAGE_SEARCH_REFUSED_${label}`).toHaveLength(0);
      expect(out.join("\n")).toMatch(why);
    });
  }
});

describe("brain image — a video --ref (#5790)", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    writeFileSync(join(root, "photos", "harbour.webm"), new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]));
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
  });

  test("a .webm --ref goes to Nano Banana 3 as a video block", async () => {
    expect(
      await run(["a poster of this clip", "--ref", "photos/harbour.webm", "--out", "p.png"]),
    ).toBe(0);
    const body = sentJson();
    expect(body.model).toBe("gemini-nano-banana-3");
    expect(body.input[1], "IMAGE_VIDEO_REF").toEqual({
      type: "video",
      mime_type: "video/webm",
      data: Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).toString("base64"),
    });
  });

  test("a video --ref pinned to OpenAI is refused before any request", async () => {
    expect(await run(["x", "--ref", "photos/harbour.webm", "--model", SUNBURST])).toBe(1);
    expect(calls, "IMAGE_VIDEO_OPENAI_REFUSED").toHaveLength(0);
    expect(out.join("\n")).toContain(`${SUNBURST} does not`);
  });
});

describe("brain image — layered SVG on Nano Banana 3 (#5784)", () => {
  const NB3 = "gemini-nano-banana-3";
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
  });

  test("with both keys, --format svg goes to Nano Banana 3 and writes the .svg and its .png preview", async () => {
    const sent = serveLayered(layeredAnswer(LAYERED_SVG()));
    expect(await run(["the Ithaca harbour badge", "--format", "svg", "--out", "badge.svg"])).toBe(
      0,
    );
    expect(JSON.parse(sent[0].init.body as string), "IMAGE_SVG_NB3_TASK").toMatchObject({
      model: NB3,
      generation_config: { image_config: { task: "svg_layering" } },
    });
    const r = report();
    expect(r, "IMAGE_SVG_NB3_OUTPUTS").toMatchObject({
      model: NB3,
      outputs: ["badge.svg", "badge-2.png"],
      costUsd: null,
      renamed: null,
    });
    const svg = readFileSync(join(root, "badge.svg"), "utf8");
    expect(svg).toContain('<g id="layer-title">');
    expect(svg).toContain(`data:font/woff2;base64,${LAYERED_FONT}`);
    expect(readOutput("badge-2.png")).toBe("fake-png-bytes");
    expect(sent.map((c) => new URL(c.url).hostname).sort()).toEqual([
      "fonts.googleapis.com",
      "fonts.gstatic.com",
      "generativelanguage.googleapis.com",
    ]);
  });

  test("an SVG from a reference image goes to Nano Banana 3 and sends the image", async () => {
    writeHouse();
    const sent = serveLayered(layeredAnswer(LAYERED_SVG()));
    expect(
      await run(["layer this", "--format", "svg", "--ref", "photos/house.png", "--out", "h.svg"]),
    ).toBe(0);
    const body = JSON.parse(sent[0].init.body as string);
    expect(body.model).toBe(NB3);
    expect(body.input.map((part: { type: string }) => part.type)).toEqual(["text", "image"]);
  });

  test("an SVG that is not static writes nothing and exits 1", async () => {
    serveLayered(layeredAnswer(LAYERED_SVG("<script>alert(1)</script>")));
    expect(await run(["x", "--format", "svg", "--out", "bad.svg"])).toBe(1);
    expect(existsSync(join(root, "bad.svg")), "IMAGE_SVG_NB3_NOTHING_WRITTEN").toBe(false);
    expect(existsSync(join(root, "bad-2.png"))).toBe(false);
    expect(out.join("\n")).toMatch(/not static/);
  });

  test("--format svg pinned to GPT Image 2.6 Sunburst behaves as before", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({ data: [{ b64_json: Buffer.from(svg).toString("base64") }] }),
        {
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as typeof fetch;
    expect(await run(["x", "--format", "svg", "--model", SUNBURST, "--out", "s.svg"])).toBe(0);
    expect(calls[0].url, "IMAGE_SVG_SUNBURST_UNCHANGED").toEndWith("/images/generations");
    expect(sentJson()).toMatchObject({ model: SUNBURST, output_format: "svg" });
    writeHouse();
    expect(
      await run(["x", "--format", "svg", "--model", SUNBURST, "--ref", "photos/house.png"]),
    ).toBe(1);
    expect(out.join("\n")).toContain(`${SUNBURST} authors SVG on new images only`);
  });

  test("a dry run picks Nano Banana 3 and leaves the cost unknown", async () => {
    expect(await run(["x", "--format", "svg", "--dry-run"])).toBe(0);
    expect(report()).toMatchObject({ model: NB3, estimatedCostUsd: null });
  });
});

describe("brain image — --thinking (#5783)", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
  });

  test("--thinking high on Nano Banana 3 sends generation_config.thinking_level", async () => {
    expect(
      await run([
        "the Ithaca harbour, every boat labelled",
        "--thinking",
        "high",
        "--out",
        "h.png",
      ]),
    ).toBe(0);
    expect(sentJson(), "IMAGE_THINKING_SENT").toMatchObject({
      model: "gemini-nano-banana-3",
      generation_config: { thinking_level: "high" },
    });
  });

  test("unset, the request carries no thinking level", async () => {
    expect(await run(["the Ithaca harbour", "--out", "h.png"])).toBe(0);
    expect(sentJson(), "IMAGE_THINKING_UNSET").not.toHaveProperty("generation_config");
  });

  test("a level the pinned model lacks, or an unknown one, is refused before any request", async () => {
    expect(await run(["x", "--thinking", "medium", "--model", "gemini-3.1-flash-image"])).toBe(1);
    expect(out.join("\n"), "IMAGE_THINKING_PIN_REFUSED").toContain(
      "gemini-3.1-flash-image does not",
    );
    out = [];
    expect(await run(["x", "--thinking", "low"])).toBe(1);
    expect(out.join("\n"), "IMAGE_THINKING_UNKNOWN").toBe(
      '--thinking must be one of minimal, medium, high (got "low")',
    );
    expect(calls).toHaveLength(0);
  });
});

describe("brain image — every image an interaction returns (#5782)", () => {
  const SVG_DOC = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  let answer: unknown;
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "placeholder-never-sent";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify(answer), {
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });
  const images = (...parts: [string, string][]) => ({
    steps: [
      { type: "thought", content: [{ type: "image", data: b64("draft"), mime_type: "image/png" }] },
      {
        type: "model_output",
        content: parts.map(([text, mime]) => ({ type: "image", data: b64(text), mime_type: mime })),
      },
    ],
  });

  test("format correction applies separately to the first image and each sibling", async () => {
    answer = images(["first", "image/webp"], ["next", "image/jpeg"], ["last", "image/png"]);
    expect(await run(["Ithaca", "--out", "photos/loom.v2.png"])).toBe(0);
    const r = report();
    expect(r.output).toBe("photos/loom.v2.webp");
    expect(r.renamed).toBe("photos/loom.v2.png → photos/loom.v2.webp (model returned webp)");
    expect(r.bytes).toBe(5);
    expect(r.outputs).toEqual([
      "photos/loom.v2.webp",
      "photos/loom.v2-2.jpeg",
      "photos/loom.v2-3.png",
    ]);
    expect(r.outputs.map(readOutput)).toEqual(["first", "next", "last"]);
    expect(existsSync(join(root, "photos/loom.v2.png"))).toBe(false);
  });

  test("a JPG suffix already describes JPEG bytes without renaming", async () => {
    answer = images(["sails", "image/jpeg"]);
    expect(await run(["Ithaca", "--out", "sails.JPG"])).toBe(0);
    expect(report()).toMatchObject({ output: "sails.JPG", outputs: ["sails.JPG"], renamed: null });
    expect(readOutput("sails.JPG")).toBe("sails");
  });

  test("human output lists the written paths and explains a corrected name", async () => {
    answer = images(["one", "image/png"], ["two", "image/webp"]);
    expect(await human(["Ithaca", "--out", "layers.jpg"])).toBe(0);
    expect(out).toEqual([
      "Wrote layers.png, layers-2.webp via gemini/gemini-nano-banana-3",
      expect.stringContaining("default image model"),
      "  renamed: layers.jpg → layers.png (model returned png)",
    ]);
    expect(readOutput("layers.png")).toBe("one");
    expect(readOutput("layers-2.webp")).toBe("two");
  });

  test("three images are written in order as siblings, and outputs lists all three", async () => {
    answer = images(["one", "image/png"], ["two", "image/png"], ["three", "image/png"]);
    expect(await run(["the loom's layers", "--out", "loom.png"])).toBe(0);
    const r = report();
    expect(r.outputs, "IMAGE_MULTI_OUTPUTS").toEqual(["loom.png", "loom-2.png", "loom-3.png"]);
    expect(r.output).toBe("loom.png");
    expect(r.outputs.map(readOutput), "IMAGE_MULTI_ORDER").toEqual(["one", "two", "three"]);
    // The thought step's draft is never written.
    expect(existsSync(join(root, "loom-4.png")), "IMAGE_MULTI_NO_THOUGHT").toBe(false);
    // No usage reported: the cost is unknown, not three per-image prices.
    expect(r.costUsd, "IMAGE_MULTI_COST_UNKNOWN").toBeNull();
  });

  test("an SVG and its PNG preview are a .svg and a .png", async () => {
    answer = images([SVG_DOC, "image/svg+xml"], ["preview", "image/png"]);
    expect(await run(["the Ithaca crest", "--out", "crest.svg"])).toBe(0);
    expect(report().outputs, "IMAGE_MULTI_EXTENSIONS").toEqual(["crest.svg", "crest-2.png"]);
    expect(readOutput("crest.svg")).toBe(SVG_DOC);
    expect(readOutput("crest-2.png")).toBe("preview");
  });

  test("a single image keeps its name, its outputs and its per-image price", async () => {
    answer = images(["only", "image/png"]);
    expect(await run(["the Ithaca harbour", "--out", "harbour.png"])).toBe(0);
    expect(report(), "IMAGE_SINGLE_UNCHANGED").toMatchObject({
      output: "harbour.png",
      outputs: ["harbour.png"],
      costUsd: 0.0336,
      renamed: null,
    });
  });
});

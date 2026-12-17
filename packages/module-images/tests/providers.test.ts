/**
 * Provider request-shaping and response-decoding, with `fetch` stubbed.
 *
 * Offline stubs and loopback transports check the wire shape each vendor documents, because
 * that is where a silent mistake lives — a header in the wrong place, a mask
 * sent as JSON, or a refusal read as success.
 */

import { inflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";

import { PROVIDER_RESPONSE_LIMITS } from "../src/providers/bounded";
import { estimateGeminiCost, geminiCostFromUsage, geminiProvider } from "../src/providers/gemini";
import {
  estimateOpenAiOutputCost,
  openAiCostFromUsage,
  openaiProvider,
} from "../src/providers/openai";
import { pngChunks } from "../src/png";
import { markupProblem } from "../src/markup";
import { rasterLayers, staticSvgProblem } from "../src/svg";
import { ImageProviderError, type ImageInput, type ImageRequest } from "../src/types";
import { grainPng, jpeg, png, rgbaMask, webp } from "./image-bytes";

const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
const realFetch = globalThis.fetch;
afterEach(() => {
  Object.defineProperty(globalThis, "fetch", fetchDescriptor);
});

/** One-shot fetch stub that records what it was called with. */
function stub(response: unknown, init: { status?: number } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, reqInit?: RequestInit) => {
    calls.push({ url: String(url), init: reqInit ?? {} });
    return new Response(JSON.stringify(response), {
      status: init.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

const SUNBURST = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";
const PNG_B64 = Buffer.from("fake-png-bytes").toString("base64");
const ref = (): ImageInput => ({
  data: new Uint8Array([1, 2, 3]),
  mime: "image/png",
  label: "a.png",
});

/**
 * The capability tables are also copy: `brain image models` prints `summary`
 * verbatim, and the skill teaches from it. Both claims guarded here were shipped
 * once, sourced from vendor documentation, and retracted in `evidence.ts` when
 * the public arenas said the opposite. Routing was corrected; these strings and
 * flags were not, so they kept telling users the retracted version for a whole
 * release. That is what this block exists to prevent happening twice.
 */
describe("capability tables agree with the evidence", () => {
  const ALL = [...openaiProvider.models, ...geminiProvider.models];

  test("no summary re-asserts a retracted claim", () => {
    for (const m of ALL) {
      // "Gemini renders text better" — backwards; gpt-image-2 leads the
      // dedicated text-rendering board by ~130-155 Elo.
      if (m.provider === "gemini") expect(m.summary).not.toMatch(/text render/i);
      // "Gemini keeps characters consistent" — no independent benchmark exists
      // and Google's own card is a tie inside the error bars, so a summary may
      // state the documented ceiling but never claim it as a win.
      expect(m.summary).not.toMatch(/consistency/i);
    }
  });

  test("no model inherits the text-rendering lead measured on retired gpt-image-2", () => {
    // The arena lead was measured on gpt-image-2. A successor's name is not a
    // measurement, so no 2.5 or 2.6 model — and no Gemini model — claims it.
    expect(ALL.filter((m) => m.strongTextRendering).map((m) => m.id)).toEqual([]);
  });

  test("no summary claims the retired transparency split", () => {
    for (const m of ALL) expect(m.summary).not.toMatch(/gpt-image-1\.5|gpt-image-2\b(?!\.)/);
  });

  test("the 2.5 and 2.6 models carry no borrowed per-image price", () => {
    // Billed per token: the retired per-image table must not stand in for them.
    for (const m of openaiProvider.models) expect(m.approxCostUsd1K).toBeNull();
  });
});

describe("openai provider", () => {
  test("generation posts JSON to /images/generations with a bearer token", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }], usage: { total_tokens: 10 } });
    const result = await openaiProvider.generate(
      SUNBURST,
      { prompt: "a cat", size: "1024x1024", quality: "high", format: "png" },
      "sk-test",
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).toBe("https://api.openai.com/v1/images/generations");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test");
    expect(headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body).toMatchObject({
      model: SUNBURST,
      prompt: "a cat",
      size: "1024x1024",
      quality: "high",
    });

    expect(result.images).toHaveLength(1);
    expect(result.images[0].mime).toBe("image/png");
    expect(Buffer.from(result.images[0].data).toString()).toBe("fake-png-bytes");
    expect(result.model).toBe(SUNBURST);
    // No usable usage in the reply: the cost is unknown, not a table lookup.
    expect(result.costUsd).toBeUndefined();
  });

  test("the cost comes from the reported token usage at the published rates", async () => {
    stub({
      data: [{ b64_json: PNG_B64 }],
      usage: {
        input_tokens: 100,
        output_tokens: 1000,
        input_tokens_details: { text_tokens: 60, image_tokens: 40 },
      },
    });
    const result = await openaiProvider.generate(FLARE, { prompt: "x" }, "k");
    // 60 text in at $5/M + 40 image in at $8/M + 1000 image out at $30/M.
    expect(result.costUsd).toBeCloseTo(0.03062, 10);
    expect(result.costIsEstimate).toBe(true);
    expect(openAiCostFromUsage(SUNBURST, { output_tokens: 1000 })).toBeUndefined();
    expect(
      openAiCostFromUsage("gpt-image-2", {
        output_tokens: 1,
        input_tokens_details: { text_tokens: 1, image_tokens: 0 },
      }),
    ).toBeUndefined();
  });

  for (const model of [SUNBURST, FLARE]) {
    for (const quality of ["xhigh", "max"] as const) {
      for (const format of ["png", "webp"] as const) {
        test(`${model} sends quality ${quality} and a transparent ${format} unchanged on generation`, async () => {
          const calls = stub({ data: [{ b64_json: PNG_B64 }] });
          const result = await openaiProvider.generate(
            model,
            { prompt: "a logo", quality, transparent: true, format },
            "k",
          );
          const body = JSON.parse(calls[0].init.body as string);
          expect(body.model).toBe(model);
          expect(body.quality).toBe(quality);
          expect(body.background).toBe("transparent");
          expect(body.output_format).toBe(format);
          expect(result.model).toBe(model);
        });

        test(`${model} sends quality ${quality} and a transparent ${format} unchanged on a masked edit`, async () => {
          const calls = stub({ data: [{ b64_json: PNG_B64 }] });
          await openaiProvider.generate(
            model,
            { prompt: "sky", quality, transparent: true, format, references: [ref()], mask: ref() },
            "k",
          );
          expect(calls[0].url).toBe("https://api.openai.com/v1/images/edits");
          const form = calls[0].init.body as FormData;
          expect(form.get("model")).toBe(model);
          expect(form.get("quality")).toBe(quality);
          expect(form.get("background")).toBe("transparent");
          expect(form.get("output_format")).toBe(format);
          expect(form.get("mask")).toBeInstanceOf(Blob);
        });
      }
    }
  }

  test("a transparent edit with no format asks for png explicitly", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await openaiProvider.generate(
      FLARE,
      { prompt: "x", transparent: true, references: [ref()] },
      "k",
    );
    const form = calls[0].init.body as FormData;
    expect(form.get("output_format")).toBe("png");
    expect(form.get("background")).toBe("transparent");
  });

  test("generation preserves an explicit size, count and complexity with mixed image data", async () => {
    const usage = { output_tokens: 2, input_tokens_details: { text_tokens: 10, image_tokens: 5 } };
    const calls = stub({
      data: [{ b64_json: "AAE=" }, {}, { b64_json: "" }, { b64_json: 42 }, { b64_json: "/wI=" }],
      usage,
    });
    const result = await openaiProvider.generate(
      FLARE,
      {
        prompt: "Ithaca",
        size: "1360x768",
        aspect: "1:1",
        n: 2,
        format: "webp",
        quality: "medium",
        complexity: "low",
      },
      "k",
    );
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      model: FLARE,
      prompt: "Ithaca",
      size: "1360x768",
      n: 2,
      output_format: "webp",
      quality: "medium",
      complexity: "low",
    });
    expect(result).toMatchObject({ provider: "openai", model: FLARE, usage, costIsEstimate: true });
    expect(result.images).toEqual([
      { data: Uint8Array.of(0, 1), mime: "image/webp" },
      { data: Uint8Array.of(255, 2), mime: "image/webp" },
    ]);
  });

  test("aspect becomes pixels and single-image generation omits the count", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await openaiProvider.generate(
      SUNBURST,
      { prompt: "Ithaca", aspect: "9:16", resolution: "2K", transparent: true, n: 1 },
      "k",
    );
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      model: SUNBURST,
      prompt: "Ithaca",
      quality: "max",
      complexity: "high",
      size: "1536x2736",
      background: "transparent",
      output_format: "png",
    });
  });

  test("a custom size is sent as exact pixels", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    const result = await openaiProvider.generate(
      FLARE,
      { prompt: "x", size: "1360x768", transparent: true },
      "k",
    );
    expect(result.images[0].mime).toBe("image/png");
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({
      size: "1360x768",
      background: "transparent",
    });
  });

  for (const retired of ["gpt-image-2", "gpt-image-1.5"]) {
    test(`retired ${retired} is refused before any request`, async () => {
      const calls = stub({ data: [{ b64_json: PNG_B64 }] });
      await expect(openaiProvider.generate(retired, { prompt: "x" }, "k")).rejects.toThrow(
        /retired/,
      );
      expect(calls).toHaveLength(0);
    });
  }

  test("a transparent JPEG is refused before any request", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await expect(
      openaiProvider.generate(SUNBURST, { prompt: "x", transparent: true, format: "jpeg" }, "k"),
    ).rejects.toThrow(/alpha/);
    expect(calls).toHaveLength(0);
  });

  test("`auto` size is omitted rather than sent literally", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await openaiProvider.generate(SUNBURST, { prompt: "x", size: "auto" }, "k");
    expect(JSON.parse(calls[0].init.body as string).size).toBeUndefined();
  });

  test("references switch it to multipart /images/edits", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    const second = { data: Uint8Array.of(0, 9, 8, 7).subarray(1), mime: "image/jpeg" };
    await openaiProvider.generate(
      FLARE,
      { prompt: "edit it", aspect: "16:9", complexity: "medium", references: [ref(), second] },
      "k",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe("POST");

    expect(calls[0].url).toBe("https://api.openai.com/v1/images/edits");
    const body = calls[0].init.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(body.get("model")).toBe(FLARE);
    // Reference images repeat under `image[]`, which is the documented field.
    expect(body.get("prompt")).toBe("edit it");
    expect(body.get("size")).toBe("1360x768");
    expect(body.get("complexity")).toBe("medium");
    const files = body.getAll("image[]") as File[];
    expect(files.map((f) => [f.name, f.type])).toEqual([
      ["a.png", "image/png"],
      ["image-1.png", "image/jpeg"],
    ]);
    expect(
      await Promise.all(files.map(async (f) => [...new Uint8Array(await f.arrayBuffer())])),
    ).toEqual([
      [1, 2, 3],
      [9, 8, 7],
    ]);
    // Content-Type must NOT be set by hand — fetch adds the multipart boundary.
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("authorization")).toBe("Bearer k");
    expect(headers.has("content-type")).toBe(false);
  });

  test("a mask rides along as a PNG part", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await openaiProvider.generate(
      SUNBURST,
      {
        prompt: "sky",
        references: [ref()],
        mask: { ...ref(), data: Uint8Array.of(9, 0, 255) },
        size: "auto",
      },
      "k",
    );
    const body = calls[0].init.body as FormData;
    expect(body.has("size")).toBe(false);
    const part = body.get("mask") as File;
    expect(part).toBeInstanceOf(Blob);
    expect([part.name, part.type]).toEqual(["mask.png", "image/png"]);
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([9, 0, 255]);
  });

  test("a billing 429 is reported as not retryable", async () => {
    for (const code of [
      "credit_balance_exhausted",
      "organization_spend_limit_exceeded",
      "project_spend_limit_exceeded",
      "organization_usage_limit_exceeded",
      "insufficient_quota",
    ]) {
      const calls = stub(
        { error: { message: "quota", code, type: "rate_limit_exceeded" } },
        { status: 429 },
      );
      await expect(
        openaiProvider.generate(SUNBURST, { prompt: "x" }, "k"),
        code,
      ).rejects.toMatchObject({
        opts: { retryable: false, status: 429, code },
        message: expect.stringContaining("billing limit — retrying will not help"),
      });
      expect(calls).toHaveLength(1);
    }
  });

  test("status, relay and preview errors give actionable hints", async () => {
    for (const [status, type, message, format, hint] of [
      [401, "invalid", "unknown", "png", "check OPENAI_API_KEY"],
      [403, "invalid", "unavailable", "png", "region not supported, or the org is not verified"],
      [403, "brain_provider_refused", "refused", "png", null],
      [403, "budget_exceeded", "limit", "png", null],
      [
        400,
        "invalid",
        "Model unavailable",
        "png",
        "GPT-image models require API Organization Verification",
      ],
      [400, "invalid", "Model needs preview", "gif", "GIF output needs GIF preview access"],
      [403, "invalid", "GIF disabled", "gif", "GIF output needs GIF preview access"],
      [429, "insufficient_quota", "quota", "png", "billing limit"],
      [499, "invalid", "closed", "png", null],
      [500, "internal", "busy", "png", null],
    ] as const) {
      const calls = stub({ error: { message, type } }, { status });
      const error = await openaiProvider
        .generate(SUNBURST, { prompt: "Ithaca", format }, "k")
        .catch((e) => e);
      expect(error).toBeInstanceOf(ImageProviderError);
      expect(error.opts).toEqual({ status, code: type, retryable: status === 500 });
      if (hint) expect(error.message).toContain(hint);
      else expect(error.message).toBe(`OpenAI: ${message}`);
      if (format === "gif")
        expect(error.message).not.toMatch(/region not supported|Organization Verification/);
      expect(calls).toHaveLength(1);
    }
  });

  test("a rate-limit 429 is reported as retryable", async () => {
    stub({ error: { message: "slow down", code: "rate_limit_exceeded" } }, { status: 429 });
    await expect(openaiProvider.generate(SUNBURST, { prompt: "x" }, "k")).rejects.toMatchObject({
      opts: { retryable: true },
    });
  });

  test("a moderation refusal names itself", async () => {
    stub(
      {
        error: {
          message: "blocked",
          code: "moderation_blocked",
          moderation_details: { stage: "prompt" },
        },
      },
      { status: 400 },
    );
    await expect(openaiProvider.generate(SUNBURST, { prompt: "x" }, "k")).rejects.toMatchObject({
      opts: { status: 400, code: "moderation_blocked", retryable: false },
      message: 'OpenAI: blocked (refused by moderation — {"stage":"prompt"})',
    });
  });

  test("an empty data array is an error, not an empty file", async () => {
    stub({ data: [] });
    await expect(openaiProvider.generate(SUNBURST, { prompt: "x" }, "k")).rejects.toThrow(
      /no image data/,
    );
  });
});

describe("openai provider — 2.6 quality and complexity defaults (#3782)", () => {
  test("a direct generation without quality or complexity sends max and high to 2.6", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await openaiProvider.generate("gpt-image-2.6-flare", { prompt: "x" }, "k");
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({
      quality: "max",
      complexity: "high",
    });
  });

  test("a direct call with complexity on a 2.5 model refuses before fetch", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await expect(
      openaiProvider.generate("gpt-image-2.5-sunburst", { prompt: "x", complexity: "low" }, "k"),
    ).rejects.toThrow(/complexity/);
    expect(calls).toHaveLength(0);
  });
});

/** Fetch stub answering each call with the next scripted response. */
function sequence(responses: { status: number; body: string }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, reqInit?: RequestInit) => {
    calls.push({ url: String(url), init: reqInit ?? {} });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`unexpected request ${calls.length}`);
    return new Response(next.body, {
      status: next.status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

const QUALITY_REJECTED = {
  status: 400,
  body: JSON.stringify({
    error: {
      message: "Unsupported quality tier",
      type: "invalid_request_error",
      param: "quality",
    },
  }),
};
const IMAGE_OK = {
  status: 200,
  body: JSON.stringify({
    data: [{ b64_json: PNG_B64 }],
    usage: { output_tokens: 1000, input_tokens_details: { text_tokens: 10, image_tokens: 0 } },
  }),
};

/** The quality each recorded call sent, from its JSON body or its multipart form. */
function sentQualities(calls: { init: RequestInit }[]): unknown[] {
  return calls.map((c) =>
    c.init.body instanceof FormData
      ? c.init.body.get("quality")
      : JSON.parse(c.init.body as string).quality,
  );
}

/** Everything a call sent except its quality, comparable across attempts. */
async function sentWithoutQuality(call: { init: RequestInit }): Promise<unknown> {
  const body = call.init.body;
  if (!(body instanceof FormData)) {
    const { quality: _quality, ...rest } = JSON.parse(body as string);
    return rest;
  }
  const parts: [string, unknown][] = [];
  for (const [key, value] of body.entries()) {
    if (key === "quality") continue;
    parts.push([
      key,
      // A file part is compared by its bytes; the DOM types name every entry a string here.
      (value as unknown) instanceof Blob
        ? [...new Uint8Array(await (value as unknown as Blob).arrayBuffer())]
        : value,
    ]);
  }
  return parts;
}

describe("openai provider — default quality falls back a tier on a quality rejection (#3984)", () => {
  const kinds: [string, ImageRequest][] = [
    ["generation", { prompt: "x", size: "1024x1024" }],
    ["edit", { prompt: "edit it", size: "1024x1024", references: [ref()], mask: ref() }],
  ];

  for (const [kind, req] of kinds) {
    test(`${kind}: a first-attempt success sends max once and adds no note`, async () => {
      const calls = sequence([IMAGE_OK]);
      const result = await openaiProvider.generate(SUNBURST, req, "k");
      expect(sentQualities(calls)).toEqual(["max"]);
      expect(result.note).toBeUndefined();
    });

    test(`${kind}: a rejected max is retried at xhigh, with every other field unchanged`, async () => {
      const calls = sequence([QUALITY_REJECTED, IMAGE_OK]);
      const result = await openaiProvider.generate(SUNBURST, req, "k");
      expect(sentQualities(calls)).toEqual(["max", "xhigh"]);
      const endpoint = kind === "edit" ? "edits" : "generations";
      for (const call of calls) {
        expect(call.url).toBe(`https://api.openai.com/v1/images/${endpoint}`);
        expect(call.init.method).toBe("POST");
        expect(new Headers(call.init.headers).get("authorization")).toBe("Bearer k");
      }
      expect(await sentWithoutQuality(calls[1])).toEqual(await sentWithoutQuality(calls[0]));
      expect(result.note).toBe("OpenAI rejected the default quality max; generated at xhigh");
      // The cost is the successful call's own usage.
      expect(result.costUsd).toBeCloseTo(0.03005, 10);
    });

    test(`${kind}: rejected max and xhigh are retried at high`, async () => {
      const calls = sequence([QUALITY_REJECTED, QUALITY_REJECTED, IMAGE_OK]);
      const result = await openaiProvider.generate(SUNBURST, req, "k");
      expect(sentQualities(calls)).toEqual(["max", "xhigh", "high"]);
      expect(await sentWithoutQuality(calls[2])).toEqual(await sentWithoutQuality(calls[0]));
      expect(result.note).toBe(
        "OpenAI rejected the default quality max, then xhigh; generated at high",
      );
    });

    test(`${kind}: a rejected high surfaces the error after three attempts`, async () => {
      const calls = sequence([QUALITY_REJECTED, QUALITY_REJECTED, QUALITY_REJECTED, IMAGE_OK]);
      await expect(openaiProvider.generate(SUNBURST, req, "k")).rejects.toThrow(
        "OpenAI: Unsupported quality tier",
      );
      expect(sentQualities(calls)).toEqual(["max", "xhigh", "high"]);
    });
  }

  test("a different second error ends the fallback on an edit", async () => {
    const calls = sequence([
      QUALITY_REJECTED,
      { status: 400, body: JSON.stringify({ error: { param: "size", message: "bad size" } }) },
      IMAGE_OK,
    ]);
    await expect(
      openaiProvider.generate(FLARE, { prompt: "Ithaca", references: [ref()] }, "k"),
    ).rejects.toThrow("OpenAI: bad size");
    expect(sentQualities(calls)).toEqual(["max", "xhigh"]);
  });

  test("the 2.5 pair falls back the same way", async () => {
    for (const model of ["gpt-image-2.5-sunburst", "gpt-image-2.5-flare"]) {
      const calls = sequence([QUALITY_REJECTED, IMAGE_OK]);
      await openaiProvider.generate(model, { prompt: "x" }, "k");
      expect(sentQualities(calls)).toEqual(["max", "xhigh"]);
    }
  });

  for (const quality of ["low", "medium", "high", "xhigh", "max", "auto"] as const) {
    test(`an explicit ${quality} is sent once and never changed by a quality rejection`, async () => {
      const calls = sequence([QUALITY_REJECTED, IMAGE_OK]);
      await expect(
        openaiProvider.generate(SUNBURST, { prompt: "x", quality }, "k"),
      ).rejects.toThrow("OpenAI: Unsupported quality tier");
      expect(sentQualities(calls)).toEqual([quality]);
    });
  }

  const notQualityRejections: [string, { status: number; body: string }][] = [
    [
      "another param",
      { status: 400, body: JSON.stringify({ error: { message: "bad size", param: "size" } }) },
    ],
    ["a missing param", { status: 400, body: JSON.stringify({ error: { message: "bad" } }) }],
    [
      "another status",
      { status: 422, body: JSON.stringify({ error: { message: "bad", param: "quality" } }) },
    ],
    ["a non-JSON body", { status: 400, body: "<html>quality</html>" }],
    ["a malformed error", { status: 400, body: JSON.stringify({ error: "quality" }) }],
  ];
  for (const [what, response] of notQualityRejections) {
    test(`${what} does not trigger a tier change`, async () => {
      const calls = sequence([response, IMAGE_OK]);
      await expect(openaiProvider.generate(SUNBURST, { prompt: "x" }, "k")).rejects.toThrow(
        /^OpenAI: /,
      );
      expect(sentQualities(calls)).toEqual(["max"]);
    });
  }
});

describe("openai provider — animated GIF (#3783)", () => {
  test("only the 2.6 pair lists gif among its formats", () => {
    const gif = openaiProvider.models
      .filter((m) => m.outputFormats.includes("gif"))
      .map((m) => m.id);
    expect(gif).toEqual([SUNBURST, FLARE]);
  });

  test("a GIF response is decoded as image/gif", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    const result = await openaiProvider.generate(
      SUNBURST,
      { prompt: "x", format: "gif", frames: 4, frameDurationMs: 125 },
      "k",
    );
    expect(result.images[0].mime).toBe("image/gif");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      output_format: "gif",
      frame_count: 4,
      frame_duration_ms: 125,
    });
  });

  test("GIF edits send frame settings only when specified", async () => {
    for (const settings of [{ frames: 6, frameDurationMs: 80 }, {}]) {
      const calls = stub({ data: [{ b64_json: PNG_B64 }] });
      await openaiProvider.generate(
        FLARE,
        { prompt: "Ithaca", format: "gif", references: [ref()], ...settings },
        "k",
      );
      const form = calls[0].init.body as FormData;
      expect(form.get("output_format")).toBe("gif");
      expect([form.get("frame_count"), form.get("frame_duration_ms")]).toEqual(
        settings.frames ? ["6", "80"] : [null, null],
      );
    }
  });

  const refusals: [string, Parameters<typeof openaiProvider.generate>[1], string, RegExp][] = [
    ["GIF on a 2.5 model", { prompt: "x", format: "gif" }, "gpt-image-2.5-flare", /GIF/],
    [
      "GIF with a mask",
      { prompt: "x", format: "gif", references: [ref()], mask: ref() },
      SUNBURST,
      /mask/,
    ],
    [
      "GIF with transparency",
      { prompt: "x", format: "gif", transparent: true },
      SUNBURST,
      /transparent/,
    ],
    [
      "duration without GIF",
      { prompt: "x", format: "png", frameDurationMs: 20 },
      SUNBURST,
      /GIF output only/,
    ],
    ["frames without GIF", { prompt: "x", format: "png", frames: 4 }, SUNBURST, /GIF output only/],
  ];
  for (const [label, req, model, message] of refusals) {
    test(`a direct call with ${label} refuses before fetch`, async () => {
      const calls = stub({ data: [{ b64_json: PNG_B64 }] });
      await expect(openaiProvider.generate(model, req, "k")).rejects.toThrow(message);
      expect(calls).toHaveLength(0);
    });
  }
});

describe("openai provider — static SVG (#3784)", () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';

  test("only the 2.6 pair lists svg among its formats", () => {
    expect(
      openaiProvider.models.filter((m) => m.outputFormats.includes("svg")).map((m) => m.id),
    ).toEqual([SUNBURST, FLARE]);
  });

  test("an SVG response is decoded as image/svg+xml with its cost unknown", async () => {
    stub({
      data: [{ b64_json: Buffer.from(svg).toString("base64") }],
      usage: { output_tokens: 1, input_tokens_details: { text_tokens: 1, image_tokens: 0 } },
    });
    const result = await openaiProvider.generate(SUNBURST, { prompt: "x", format: "svg" }, "k");
    expect(result.images[0].mime).toBe("image/svg+xml");
    expect(new TextDecoder().decode(result.images[0].data)).toBe(svg);
    expect(result.costUsd).toBeUndefined();
  });

  test("an SVG's raster layers are re-encoded before it is returned (#5857)", async () => {
    const layer = grainPng(160, 160);
    const withRaster =
      '<svg xmlns="http://www.w3.org/2000/svg">' +
      `<image href="data:image/png;base64,${Buffer.from(layer).toString("base64")}"/></svg>`;
    stub({ data: [{ b64_json: Buffer.from(withRaster).toString("base64") }] });
    const result = await openaiProvider.generate(SUNBURST, { prompt: "x", format: "svg" }, "k");
    const out = new TextDecoder().decode(result.images[0].data);
    const [written] = rasterLayers(out);
    expect(written.type, "OPENAI_SVG_RASTER_REENCODED").toBe("webp");
    expect(Buffer.from(written.base64, "base64").byteLength).toBeLessThan(layer.byteLength);
    expect(staticSvgProblem(out)).toBeUndefined();
    expect(result.note).toMatch(/^embedded images re-encoded: /);
  });

  const refusals: [string, Parameters<typeof openaiProvider.generate>[1], string][] = [
    ["SVG on a 2.5 model", { prompt: "x", format: "svg" }, "gpt-image-2.5-sunburst"],
    ["SVG as an edit", { prompt: "x", format: "svg", references: [ref()] }, SUNBURST],
    ["SVG with transparency", { prompt: "x", format: "svg", transparent: true }, SUNBURST],
    ["SVG with n above 1", { prompt: "x", format: "svg", n: 2 }, SUNBURST],
  ];
  for (const [label, req, model] of refusals) {
    test(`a direct call with ${label} refuses before fetch`, async () => {
      const calls = stub({ data: [{ b64_json: PNG_B64 }] });
      await expect(openaiProvider.generate(model, req, "k")).rejects.toThrow(/SVG/);
      expect(calls).toHaveLength(0);
    });
  }

  test("a direct call that gets active SVG back throws instead of returning it", async () => {
    stub({
      data: [
        {
          b64_json: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>').toString(
            "base64",
          ),
        },
      ],
    });
    await expect(
      openaiProvider.generate(SUNBURST, { prompt: "x", format: "svg" }, "k"),
    ).rejects.toThrow(/script/);
  });
});

describe("GPT Image 2.5 and 2.6 output-token estimate", () => {
  // The guide's one calculator covers both generations (checked 2026-11-09).
  const SUNBURST = "gpt-image-2.6-sunburst";
  const EVERY = [
    "gpt-image-2.6-sunburst",
    "gpt-image-2.6-flare",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-flare",
  ];

  test("reproduces the guide's calculator example for every model: low at 1024x1024 is $0.00588", () => {
    for (const model of EVERY)
      expect(estimateOpenAiOutputCost(model, "low", "1024x1024")).toBeCloseTo(0.00588, 10);
  });

  test("token charges distinguish every input and output rate", () => {
    for (const model of EVERY) {
      const cost = (text: unknown, image: unknown, out: unknown) =>
        openAiCostFromUsage(model, {
          input_tokens_details: { text_tokens: text, image_tokens: image },
          output_tokens: out,
        });
      expect(cost(1000, 0, 0), model).toBe(0.005);
      expect(cost(0, 1000, 0), model).toBe(0.008);
      expect(cost(0, 0, 1000), model).toBe(0.03);
      for (const invalid of [undefined, null, "10"]) {
        expect(cost(invalid, 2, 3)).toBeUndefined();
        expect(cost(1, invalid, 3)).toBeUndefined();
        expect(cost(1, 2, invalid)).toBeUndefined();
      }
    }
  });

  test("follows quality and shape by the published formula", () => {
    for (const [quality, w, h, dollars] of [
      ["medium", 3840, 2160, 0.02595],
      ["medium", 1024, 640, 0.00717],
      ["high", 2400, 800, 0.02259],
      ["max", 1360, 768, 0.11838],
    ] as const) {
      for (const size of [`${w}x${h}`, `${h}x${w}`])
        expect(estimateOpenAiOutputCost(SUNBURST, quality, size), size).toBeCloseTo(dollars, 10);
    }
    // high 1536x1024: short-edge grid 48 / 1.5 = 32 → 1372 tokens.
    expect(estimateOpenAiOutputCost(SUNBURST, "high", "1536x1024")).toBeCloseTo(0.04116, 10);
    // max 1024x1024: a 96x96 grid → 7024 tokens.
    expect(estimateOpenAiOutputCost(SUNBURST, "max", "1024x1024")).toBeCloseTo(0.21072, 10);
    // xhigh 1024x1024: 64x64 → 3122 tokens.
    expect(estimateOpenAiOutputCost(FLARE, "xhigh", "1024x1024")).toBeCloseTo(0.09366, 10);
  });

  test("rounds a half-way short edge to even, as the calculator does", () => {
    // 11.5 rounds up to 12, whereas 10.5 rounds down to 10.
    expect(estimateOpenAiOutputCost(SUNBURST, "low", "1024x736")).toBeCloseTo(0.00399, 10);
    // low 1024x672: 16 / (1024/672) = 10.5 exactly. Half to even gives a 16x10
    // grid → 108 tokens; plain rounding would give 16x11 → 119.
    expect(estimateOpenAiOutputCost(SUNBURST, "low", "1024x672")).toBeCloseTo(
      (108 * 30) / 1_000_000,
      10,
    );
  });

  test("an unknown cost stays unknown", () => {
    for (const size of [
      "1024X1024",
      "1024x1024px",
      "x1024x1024",
      "3856x1600",
      "2400x784",
      "3840x2176",
      "1024x624",
    ])
      expect(estimateOpenAiOutputCost(SUNBURST, "high", size), size).toBeUndefined();
    expect(estimateOpenAiOutputCost(SUNBURST, "auto", "1024x1024")).toBeUndefined();
    expect(estimateOpenAiOutputCost(SUNBURST, undefined, "1024x1024")).toBeUndefined();
    expect(estimateOpenAiOutputCost(SUNBURST, "high", undefined)).toBeUndefined();
    expect(estimateOpenAiOutputCost(SUNBURST, "high", "auto")).toBeUndefined();
    expect(estimateOpenAiOutputCost(SUNBURST, "high", "1000x1000")).toBeUndefined();
    expect(estimateOpenAiOutputCost("gpt-image-2", "high", "1024x1024")).toBeUndefined();
  });
});

describe("gemini provider", () => {
  test("posts to /interactions with the key in a header, not the query string", async () => {
    const calls = stub({
      status: "completed",
      output_image: { data: PNG_B64, mime_type: "image/png" },
      usage: { total_tokens: 5 },
    });
    const result = await geminiProvider.generate(
      "gemini-3.1-flash-image",
      { prompt: "a cat", aspect: "16:9", resolution: "2K", format: "png" },
      "goog-key",
    );

    expect(calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls).toHaveLength(1);
    expect(calls[0].init.method).toBe("POST");
    expect(new Headers(calls[0].init.headers).get("content-type")).toBe("application/json");
    expect((calls[0].init.headers as Record<string, string>)["x-goog-api-key"]).toBe("goog-key");

    const body = JSON.parse(calls[0].init.body as string);
    expect(body.model).toBe("gemini-3.1-flash-image");
    expect(body.input[0]).toEqual({ type: "text", text: "a cat" });
    expect(body.response_format).toEqual({
      type: "image",
      mime_type: "image/png",
      aspect_ratio: "16:9",
      image_size: "2K",
    });

    expect(Buffer.from(result.images[0].data).toString()).toBe("fake-png-bytes");
    expect(result).toMatchObject({
      provider: "gemini",
      model: "gemini-3.1-flash-image",
      usage: { total_tokens: 5 },
      images: [{ mime: "image/png" }],
    });
    expect(result.costUsd).toBe(0.101); // flash @ 2K
  });

  test("references become base64 image parts in the same input array", async () => {
    const calls = stub({ output_image: { data: PNG_B64 } });
    await geminiProvider.generate(
      "gemini-3.1-flash-image",
      { prompt: "x", references: [ref()] },
      "k",
    );
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.input).toHaveLength(2);
    expect(body.input[1]).toMatchObject({ type: "image", mime_type: "image/png" });
    expect(body.input[1].data).toBe(Buffer.from([1, 2, 3]).toString("base64"));
  });

  test("a refusal arrives as HTTP 200 with no image and must not pass silently", async () => {
    stub({ status: "failed", errors: [{ code: "SAFETY", message: "blocked by policy" }] });
    await expect(
      geminiProvider.generate("gemini-3.1-flash-image", { prompt: "x" }, "k"),
    ).rejects.toThrow(/no image.*blocked by policy/s);
  });

  test("the model's words are carried through when it returns text alongside", async () => {
    stub({ output_image: { data: PNG_B64 }, output_text: "here you go" });
    const result = await geminiProvider.generate("gemini-3.1-flash-image", { prompt: "x" }, "k");
    expect(result.note).toBe("here you go");
  });

  test("Gemini HTTP errors distinguish transient and final statuses", async () => {
    for (const [status, retryable, hint] of [
      [400, false, ""],
      [429, true, " (rate limit or quota — RESOURCE_EXHAUSTED)"],
      [499, false, ""],
      [500, true, ""],
    ] as const) {
      const calls = stub({ error: { message: "try later" } }, { status });
      await expect(
        geminiProvider.generate("gemini-3.1-flash-image", { prompt: "Ithaca" }, "k"),
      ).rejects.toMatchObject({
        opts: { status, retryable },
        message: `Gemini: try later${hint}`,
      });
      expect(calls).toHaveLength(1);
    }
  });

  test("429 is retryable", async () => {
    stub({ error: { message: "RESOURCE_EXHAUSTED" } }, { status: 429 });
    await expect(
      geminiProvider.generate("gemini-3.1-flash-image", { prompt: "x" }, "k"),
    ).rejects.toMatchObject({ opts: { retryable: true } });
  });
});

describe("gemini provider — Nano Banana 3 (#5779)", () => {
  const NB3 = "gemini-nano-banana-3";
  const answer = {
    steps: [
      { type: "thought", content: [{ type: "text", text: "planning" }] },
      { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
    ],
  };

  test("sends its model ID and asks for PNG when the request names no format", async () => {
    const calls = stub(answer);
    const result = await geminiProvider.generate(
      NB3,
      { prompt: "Penelope's loom", aspect: "16:9", resolution: "2K" },
      "k",
    );
    const body = JSON.parse(calls[0].init.body as string);
    expect(calls[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(body.model).toBe(NB3);
    expect(body.response_format).toEqual({
      type: "image",
      mime_type: "image/png",
      aspect_ratio: "16:9",
      image_size: "2K",
    });
    expect(result.images[0].mime).toBe("image/png");
    expect(result.costUsd).toBe(0.0504);
  });

  test("a stated format wins over the PNG default", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(NB3, { prompt: "x", format: "jpeg" }, "k");
    expect(JSON.parse(calls[0].init.body as string).response_format.mime_type).toBe("image/jpeg");
  });

  test("the JPEG-only models still send no mime type unless asked", async () => {
    const calls = stub(answer);
    await geminiProvider.generate("gemini-3.1-flash-image", { prompt: "x" }, "k");
    expect(JSON.parse(calls[0].init.body as string).response_format).toEqual({ type: "image" });
  });

  test("a transparent request sends background transparent and asks for PNG (#5780)", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(NB3, { prompt: "the Ithaca crest", transparent: true }, "k");
    expect(JSON.parse(calls[0].init.body as string).response_format).toEqual({
      type: "image",
      mime_type: "image/png",
      background: "transparent",
    });
  });

  test("an RGBA reference keeps its PNG mime type on a transparent edit (#5780)", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(
      NB3,
      { prompt: "add a laurel", transparent: true, references: [ref()] },
      "k",
    );
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.input[1]).toMatchObject({ type: "image", mime_type: "image/png" });
    expect(body.response_format.background).toBe("transparent");
  });

  test("an opaque request sends no background, leaving the API default", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(NB3, { prompt: "x" }, "k");
    expect(JSON.parse(calls[0].init.body as string).response_format).not.toHaveProperty(
      "background",
    );
  });

  test("a direct caller asking transparency of a model without it is refused before fetch", async () => {
    const calls = stub(answer);
    await expect(
      geminiProvider.generate("gemini-3.1-flash-image", { prompt: "x", transparent: true }, "k"),
    ).rejects.toThrow(/returns no transparency/);
    await expect(
      geminiProvider.generate(NB3, { prompt: "x", transparent: true, format: "jpeg" }, "k"),
    ).rejects.toThrow(/no alpha channel/);
    expect(calls).toHaveLength(0);
  });

  test("only Nano Banana 3 among the Gemini models returns transparency", () => {
    for (const m of geminiProvider.models) {
      expect(m.transparentBackground, m.id).toBe(m.id === NB3);
    }
  });

  test("its capabilities: png and jpeg, 14 references, 1K-8K but no 512px, no quality tier", () => {
    const nb3 = geminiProvider.models.find((m) => m.id === NB3)!;
    expect(nb3.outputFormats).toEqual(["png", "jpeg", "svg"]);
    expect(nb3.defaultFormat).toBe("png");
    expect(nb3.maxReferenceImages).toBe(14);
    expect(nb3.resolutions).toEqual(["1K", "2K", "4K", "8K"]);
    expect(nb3.aspectRatios).toEqual(expect.arrayContaining(["1:4", "4:1", "1:8", "8:1", "21:9"]));
    expect(nb3.qualityControl).toBe(false);
    expect(nb3.approxCostUsd1K).toBe(0.0336);
  });

  test("prices follow Google's per-image table at 1K, 2K and 4K", () => {
    expect(estimateGeminiCost(NB3, undefined)).toBe(0.0336);
    expect(estimateGeminiCost(NB3, "1K")).toBe(0.0336);
    expect(estimateGeminiCost(NB3, "2K")).toBe(0.0504);
    expect(estimateGeminiCost(NB3, "4K")).toBe(0.113);
    expect(estimateGeminiCost(NB3, "8K")).toBe(0.3402);
    for (const [model, prices] of [
      ["gemini-3-pro-image", [0.134, 0.134, 0.134, 0.24]],
      ["gemini-3.1-flash-image", [0.045, 0.067, 0.101, 0.151]],
      ["gemini-3.1-flash-lite-image", [0.0336, 0.0336, 0.0336, 0.0336]],
    ] as const) {
      // An unlisted tier falls back to the model's 1K estimate.
      expect(
        ["512px", "1K", "2K", "4K"].map((tier) => estimateGeminiCost(model, tier)),
        model,
      ).toEqual([...prices]);
    }
    expect(estimateGeminiCost("unknown", "1K")).toBeUndefined();
  });

  test("8K and an extreme ratio reach the request as given (#5781)", async () => {
    const calls = stub(answer);
    const result = await geminiProvider.generate(
      NB3,
      { prompt: "the long road to Ithaca", aspect: "1:8", resolution: "8K" },
      "k",
    );
    expect(JSON.parse(calls[0].init.body as string).response_format).toMatchObject({
      aspect_ratio: "1:8",
      image_size: "8K",
    });
    expect(result.costUsd).toBe(0.3402);
  });

  test("only Nano Banana 3 offers 8K or the extreme ratios", () => {
    for (const m of [...openaiProvider.models, ...geminiProvider.models]) {
      expect(m.resolutions.includes("8K"), m.id).toBe(m.id === NB3);
      expect(m.aspectRatios.includes("8:1"), m.id).toBe(m.id === NB3);
    }
  });

  test("only the OpenAI models take a quality tier", () => {
    for (const m of [...openaiProvider.models, ...geminiProvider.models]) {
      expect(m.qualityControl, m.id).toBe(m.provider === "openai");
    }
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

describe("gemini provider — hard masks on Nano Banana 3 (#5786)", () => {
  const NB3 = "gemini-nano-banana-3";
  const answer = {
    steps: [
      { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
    ],
  };
  const base: ImageInput = { data: png(512, 512), mime: "image/png", label: "ithaca.png" };
  const mask: ImageInput = {
    data: rgbaMask(512, 512, (x, y) => x < 2 && y < 1),
    mime: "image/png",
    label: "ithaca-mask.png",
  };

  test("sends the base and the converted mask, each tagged, then the instruction", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(
      NB3,
      { prompt: "put a red sun in the sky", references: [base], mask },
      "k",
    );
    const input = JSON.parse(calls[0].init.body as string).input;
    expect(
      input.map((p: { type: string; annotations?: { reference_type: string }[] }) => [
        p.type,
        p.annotations?.[0]?.reference_type ?? null,
      ]),
      "GEMINI_MASK_PARTS",
    ).toEqual([
      ["image", "base_image"],
      ["image", "mask"],
      ["text", null],
    ]);
    expect(input[0].data).toBe(Buffer.from(base.data).toString("base64"));
    expect(input[1].mime_type).toBe("image/png");
    expect(input[0].annotations).toEqual([
      { type: "image_metadata", reference_type: "base_image" },
    ]);
    expect(input[1].annotations).toEqual([{ type: "image_metadata", reference_type: "mask" }]);
    // Check the actual upload independently of the provider's conversion.
    const wire = Buffer.from(input[1].data, "base64");
    expect([wire[24], wire[25]]).toEqual([8, 0]);
    expect([wire.readUInt32BE(16), wire.readUInt32BE(20)]).toEqual([512, 512]);
    const compressed = pngChunks(wire)
      .filter((c) => c.type === "IDAT")
      .map((c) => c.data);
    // Each grayscale scanline starts with a zero filter byte. Only the
    // first two pixels of the first row were transparent in the fixture.
    const expected = Buffer.alloc(513 * 512);
    expected.set([255, 255], 1);
    expect(inflateSync(Buffer.concat(compressed)), "GEMINI_MASK_CONVERTED").toEqual(expected);
    expect(input[2].text).toBe("put a red sun in the sky");
  });

  test("a direct caller is refused a mask NB3 cannot take, or any mask on another Gemini model", async () => {
    const cases: [string, ImageRequest, RegExp][] = [
      [
        NB3,
        { prompt: "x", references: [base], mask: { ...mask, data: png(512, 512) } },
        /cannot be read as a mask/,
      ],
      ["gemini-3.1-flash-image", { prompt: "x", references: [base], mask }, /takes no mask/],
    ];
    for (const [model, req, why] of cases) {
      const calls = stub(answer);
      await expect(
        geminiProvider.generate(model, req, "k"),
        `GEMINI_MASK_REFUSED_${model}`,
      ).rejects.toThrow(why);
      expect(calls).toHaveLength(0);
    }
  });
});

describe("gemini provider — markup on Nano Banana 3 (#5787)", () => {
  test("markup follows the base and precedes the instruction and extra references", async () => {
    const first = { ...ref(), data: jpeg(32, 64, 6), mime: "image/jpeg" };
    const layer = { ...ref(), data: png(64, 32) };
    const calls = stub({ output_image: { data: PNG_B64 } });
    await geminiProvider.generate(
      "gemini-nano-banana-3",
      { prompt: "Ithaca", references: [first, ref()], markup: layer },
      "k",
    );
    const input = JSON.parse(String(calls[0].init.body)).input;
    expect(input).toEqual([
      { type: "image", mime_type: "image/jpeg", data: Buffer.from(first.data).toString("base64") },
      { type: "image", mime_type: "image/png", data: Buffer.from(layer.data).toString("base64") },
      {
        type: "text",
        text: expect.stringMatching(
          /^Image 2 is a transparent annotation layer.*Do not draw the marks into the result\.\n\nIthaca$/,
        ),
      },
      { type: "image", mime_type: "image/png", data: "AQID" },
    ]);
  });

  test("a direct caller's markup is checked like OpenAI's, and refused on other Gemini models", async () => {
    const first: ImageInput = { data: png(64, 64), mime: "image/png", label: "ithaca.png" };
    const answer = {
      steps: [
        {
          type: "model_output",
          content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
        },
      ],
    };
    for (const [model, markup, why] of [
      ["gemini-nano-banana-3", png(64, 64, { colorType: 2 }), /no alpha channel/],
      ["gemini-nano-banana-3", png(32, 32), /must match the first --ref/],
      ["gemini-3.1-flash-image", png(64, 64), /takes no markup layer/],
    ] as const) {
      const calls = stub(answer);
      await expect(
        geminiProvider.generate(
          model,
          { prompt: "x", references: [first], markup: { data: markup, mime: "image/png" } },
          "k",
        ),
        `GEMINI_MARKUP_REFUSED_${model}`,
      ).rejects.toThrow(why);
      expect(calls).toHaveLength(0);
    }
  });
});

describe("gemini provider — upscale (#5785)", () => {
  const NB3 = "gemini-nano-banana-3";
  const answer = (n: number) => ({
    steps: [
      {
        type: "model_output",
        content: Array.from({ length: n }, () => ({
          type: "image",
          data: PNG_B64,
          mime_type: "image/png",
        })),
      },
    ],
  });
  const ref = (w: number, h: number): ImageInput => ({
    data: png(w, h),
    mime: "image/png",
    label: "a.png",
  });

  test("sends the images alone, the upscale task and the tier, and no text or ratio", async () => {
    const calls = stub(answer(2));
    const result = await geminiProvider.generate(
      NB3,
      { prompt: "", references: [ref(1024, 1024), ref(512, 768)], upscale: true, resolution: "4K" },
      "k",
    );
    const body = JSON.parse(calls[0].init.body as string);
    expect(
      body.input.map((p: { type: string }) => p.type),
      "GEMINI_UPSCALE_IMAGES_ONLY",
    ).toEqual(["image", "image"]);
    expect(body.generation_config, "GEMINI_UPSCALE_TASK").toEqual({
      image_config: { task: "upscale" },
    });
    expect(body.response_format).toEqual({
      type: "image",
      mime_type: "image/png",
      image_size: "4K",
    });
    // No usage reported: priced at the tier asked for, an upper bound.
    expect(result.costUsd, "GEMINI_UPSCALE_COST_FALLBACK").toBeCloseTo(
      (2 * (1120 * 1.5 + 3780 * 30)) / 1e6,
      10,
    );
  });

  test("upscale accepts fourteen inputs in order and bills reported usage first", async () => {
    const references = Array.from({ length: 14 }, (_, i) => ref(1024 + i, 1024));
    const calls = stub({
      ...answer(14),
      usage: {
        total_input_tokens: 1000,
        total_output_tokens: 2000,
        output_tokens_by_modality: [{ modality: "image", tokens: 2000 }],
      },
    });
    const result = await geminiProvider.generate(
      NB3,
      { prompt: "", upscale: true, references },
      "k",
    );
    expect(JSON.parse(String(calls[0].init.body)).input).toEqual(
      references.map((r) => ({
        type: "image",
        mime_type: r.mime,
        data: Buffer.from(r.data).toString("base64"),
      })),
    );
    expect(result.costUsd).toBeCloseTo(0.0615, 10);
  });

  test("the default tier is 2K", async () => {
    const calls = stub(answer(1));
    await geminiProvider.generate(
      NB3,
      { prompt: "", references: [ref(1024, 1024)], upscale: true },
      "k",
    );
    expect(JSON.parse(calls[0].init.body as string).response_format.image_size).toBe("2K");
  });

  test("a direct caller is refused what the API would refuse, before any request", async () => {
    const cases: [string, string, Partial<ImageRequest>, RegExp][] = [
      [
        "another model",
        "gemini-3.1-flash-image",
        { references: [ref(1024, 1024)] },
        /does not upscale/,
      ],
      ["too many", NB3, { references: Array(15).fill(ref(512, 512)) }, /1 to 14 images; got 15/],
      ["invalid last", NB3, { references: [ref(512, 512), ref(15, 100)] }, /16 to 16,384 px/],
      ["low tier", NB3, { references: [ref(512, 512)], resolution: "1K" }, /2K, 4K or 8K/],
      ["transparency", NB3, { references: [ref(512, 512)], transparent: true }, /takes no aspect/],
      ["thinking", NB3, { references: [ref(512, 512)], thinking: "high" }, /takes no aspect/],
      ["format", NB3, { references: [ref(512, 512)], format: "png" }, /takes no aspect/],
      ["no image", NB3, { references: [] }, /1 to 14 images/],
      ["a ratio", NB3, { references: [ref(1024, 1024)], aspect: "16:9" }, /takes no aspect/],
      ["1K to 8K", NB3, { references: [ref(1024, 1024)], resolution: "8K" }, /below the 2K tier/],
      ["a 1:9 image", NB3, { references: [ref(900, 100)] }, /between 1:8 and 8:1/],
    ];
    for (const [label, model, req, why] of cases) {
      const calls = stub(answer(1));
      await expect(
        geminiProvider.generate(model, { prompt: "", upscale: true, ...req }, "k"),
        `GEMINI_UPSCALE_REFUSED_${label}`,
      ).rejects.toThrow(why);
      expect(calls).toHaveLength(0);
    }
    const calls = stub({ data: [] });
    await expect(
      openaiProvider.generate(
        SUNBURST,
        { prompt: "", references: [ref(1024, 1024)], upscale: true },
        "k",
      ),
    ).rejects.toThrow(/does not upscale/);
    expect(calls).toHaveLength(0);
  });
});

describe("gemini provider — stored and continued interactions (#5788)", () => {
  const NB3 = "gemini-nano-banana-3";
  const answer = {
    id: "v1_ithaca-turn-1",
    steps: [
      { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
    ],
  };
  const sent = (calls: { init: RequestInit }[]) => JSON.parse(calls[0].init.body as string);

  test("by default nothing is stored, and no interaction ID is reported", async () => {
    const calls = stub(answer);
    const result = await geminiProvider.generate(NB3, { prompt: "x" }, "k");
    expect(sent(calls).store, "GEMINI_STORE_FALSE_DEFAULT").toBe(false);
    expect(sent(calls)).not.toHaveProperty("previous_interaction_id");
    expect(result.interactionId, "GEMINI_NO_ID_UNLESS_KEPT").toBeUndefined();
  });

  test("--keep stores the interaction and reports its ID", async () => {
    const calls = stub(answer);
    const result = await geminiProvider.generate(NB3, { prompt: "x", keep: true }, "k");
    expect(sent(calls).store, "GEMINI_STORE_KEEP").toBe(true);
    expect(result.interactionId, "GEMINI_KEPT_ID").toBe("v1_ithaca-turn-1");
  });

  test("--continue sends previous_interaction_id", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(
      NB3,
      { prompt: "now at dusk", continueFrom: "v1_ithaca-turn-1" },
      "k",
    );
    expect(sent(calls), "GEMINI_CONTINUE_SENT").toMatchObject({
      previous_interaction_id: "v1_ithaca-turn-1",
      store: false,
    });
  });

  test("a direct caller is refused keep or continue on a layered SVG, and on OpenAI", async () => {
    for (const req of [
      { prompt: "x", format: "svg", keep: true },
      { prompt: "x", format: "svg", continueFrom: "v1_a" },
    ] as const) {
      const calls = stub(answer);
      await expect(
        geminiProvider.generate(NB3, req, "k"),
        "GEMINI_SVG_SINGLE_TURN",
      ).rejects.toThrow(/single-turn/);
      expect(calls).toHaveLength(0);
    }
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await expect(
      openaiProvider.generate(SUNBURST, { prompt: "x", keep: true }, "k"),
    ).rejects.toThrow(/Gemini settings/);
    expect(calls).toHaveLength(0);
  });
});

const SUGGESTIONS_HTML =
  '<style>.chip { display: inline-block; }</style><div class="container">' +
  '<a class="chip" href="https://www.google.com/search?q=Athens+weather&amp;client=app">Athens weather</a>' +
  '<a class="chip" href="https://www.google.com/search?q=Athens+forecast">Athens <b>forecast</b></a></div>';
const groundedAnswer = (counted = true) => ({
  steps: [
    {
      type: "google_search_call",
      arguments: { queries: ["Athens weather", "Athens forecast"] },
      search_type: "web_search",
    },
    { type: "google_search_result", result: [{ search_suggestions: SUGGESTIONS_HTML }] },
    { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
  ],
  usage: counted ? { grounding_tool_count: [{ type: "google_search", count: 3 }] } : {},
});

describe("gemini provider — Google Search grounding (#5789)", () => {
  const NB3 = "gemini-nano-banana-3";
  const sent = (calls: { init: RequestInit }[]) => JSON.parse(calls[0].init.body as string);

  test("Nano Banana 3 sends web and image search; Pro sends web search alone", async () => {
    let calls = stub(groundedAnswer());
    await geminiProvider.generate(NB3, { prompt: "Athens today", search: true }, "k");
    expect(sent(calls).tools, "GEMINI_SEARCH_TOOL").toEqual([
      { type: "google_search", search_types: ["web_search", "image_search"] },
    ]);
    calls = stub(groundedAnswer());
    await geminiProvider.generate("gemini-3-pro-image", { prompt: "x", search: true }, "k");
    expect(sent(calls).tools, "GEMINI_SEARCH_TOOL_PRO").toEqual([{ type: "google_search" }]);
    calls = stub(groundedAnswer());
    const plain = await geminiProvider.generate(NB3, { prompt: "x" }, "k");
    expect(sent(calls)).not.toHaveProperty("tools");
    expect(plain.grounding).toBeUndefined();
  });

  test("the searches, their count and Google's suggestions come back", async () => {
    stub(groundedAnswer());
    const result = await geminiProvider.generate(NB3, { prompt: "x", search: true }, "k");
    expect(result.grounding, "GEMINI_GROUNDING_READ").toEqual({
      queries: ["Athens weather", "Athens forecast"],
      searches: 3,
      suggestions: [
        {
          query: "Athens weather",
          url: "https://www.google.com/search?q=Athens+weather&client=app",
        },
        { query: "Athens forecast", url: "https://www.google.com/search?q=Athens+forecast" },
      ],
      suggestionsHtml: [SUGGESTIONS_HTML],
    });
  });

  test("grounding combines only search steps and counts reported zero", async () => {
    const html =
      '<a href="https://www.google.com/search?q=Ithaca&amp;a=1&amp;b=2">  Ithaca   <b>harbour</b> </a>';
    const other = '<a href="https://www.google.com/maps?q=Ithaca">map</a>';
    for (const [counts, searches] of [
      [[0], 0],
      [[1, 3], 4],
      [[2, "4"], null],
    ] as const) {
      stub({
        steps: [
          {
            type: "other",
            arguments: { queries: ["ignore"] },
            result: [{ search_suggestions: "ignore" }],
          },
          { type: "google_search_call", arguments: { queries: [1, "Ithaca", null] } },
          { type: "google_search_call", arguments: { queries: "invalid" } },
          { type: "google_search_call", arguments: { queries: ["harbour"] } },
          {
            type: "google_search_result",
            result: [
              { search_suggestions: html },
              { search_suggestions: false },
              { search_suggestions: other },
            ],
          },
          { type: "google_search_result", result: [{ search_suggestions: SUGGESTIONS_HTML }] },
          { type: "model_output", content: [{ type: "image", data: PNG_B64 }] },
        ],
        usage: {
          grounding_tool_count: [
            { type: "other", count: 5 },
            ...counts.map((count) => ({ type: "google_search", count })),
          ],
        },
      });
      const result = await geminiProvider.generate(NB3, { prompt: "Ithaca", search: true }, "k");
      expect(result.grounding).toEqual({
        queries: ["Ithaca", "harbour"],
        searches,
        suggestionsHtml: [html, other, SUGGESTIONS_HTML],
        suggestions: [
          { query: "Ithaca harbour", url: "https://www.google.com/search?q=Ithaca&a=1&b=2" },
          {
            query: "Athens weather",
            url: "https://www.google.com/search?q=Athens+weather&client=app",
          },
          { query: "Athens forecast", url: "https://www.google.com/search?q=Athens+forecast" },
        ],
      });
    }
  });

  test("an unreported search count is null, not zero", async () => {
    stub(groundedAnswer(false));
    const result = await geminiProvider.generate(NB3, { prompt: "x", search: true }, "k");
    expect(result.grounding?.searches, "GEMINI_SEARCHES_UNKNOWN").toBeNull();
    for (const reported of [
      [],
      [{ type: "google_search" }],
      [{ type: "other", count: 2 }],
      [{ type: "google_search", count: 2 }, { type: "google_search" }],
    ]) {
      stub({ ...groundedAnswer(false), usage: { grounding_tool_count: reported } });
      const r = await geminiProvider.generate(NB3, { prompt: "x", search: true }, "k");
      expect(r.grounding?.searches, `GEMINI_SEARCHES_EMPTY_${JSON.stringify(reported)}`).toBeNull();
    }
  });

  test("a direct caller is refused grounding where there is none, before any request", async () => {
    for (const [model, req] of [
      ["gemini-3.1-flash-lite-image", { prompt: "x", search: true }],
      [NB3, { prompt: "x", search: true, format: "svg" }],
    ] as const) {
      const calls = stub(groundedAnswer());
      await expect(
        geminiProvider.generate(model, req, "k"),
        `GEMINI_SEARCH_REFUSED_${model}`,
      ).rejects.toThrow(/Google Search grounding/);
      expect(calls).toHaveLength(0);
    }
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await expect(
      openaiProvider.generate(SUNBURST, { prompt: "x", search: true }, "k"),
    ).rejects.toThrow(/Google Search grounding/);
    expect(calls).toHaveLength(0);
  });
});

describe("gemini provider — layered SVG on Nano Banana 3 (#5784)", () => {
  const NB3 = "gemini-nano-banana-3";

  test("--format svg asks for the svg_layering task and no mime type", async () => {
    const calls = serveLayered(layeredAnswer(LAYERED_SVG()));
    await geminiProvider.generate(
      NB3,
      { prompt: "the Ithaca harbour badge", format: "svg", thinking: "high" },
      "k",
    );
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.generation_config, "GEMINI_SVG_TASK").toEqual({
      thinking_level: "high",
      image_config: { task: "svg_layering" },
    });
    expect(body.response_format).toEqual({ type: "image" });
  });

  test("the SVG comes back with its web font embedded, beside its PNG preview", async () => {
    serveLayered(layeredAnswer(LAYERED_SVG()));
    const result = await geminiProvider.generate(NB3, { prompt: "x", format: "svg" }, "k");
    expect(result.images.map((i) => i.mime)).toEqual(["image/svg+xml", "image/png"]);
    const svg = Buffer.from(result.images[0].data).toString();
    expect(svg, "GEMINI_SVG_FONT_EMBEDDED").toContain(
      `url(data:font/woff2;base64,${LAYERED_FONT})`,
    );
    expect(svg).not.toContain("@import");
    expect(staticSvgProblem(svg)).toBeUndefined();
    // Neither the processing steps' code nor the thought reaches the note.
    expect(result.note, "GEMINI_SVG_PROCESSING_IGNORED").toBeUndefined();
    // No per-modality split in this task's usage: the cost is unknown.
    expect(result.costUsd).toBeUndefined();
  });

  test("an SVG that is not static is refused, not returned", async () => {
    serveLayered(layeredAnswer(LAYERED_SVG("<script>alert(1)</script>")));
    await expect(
      geminiProvider.generate(NB3, { prompt: "x", format: "svg" }, "k"),
      "GEMINI_SVG_ACTIVE_REFUSED",
    ).rejects.toThrow(/not static \(it contains a <script> element\); nothing was written/);
  });

  test("an SVG under another type label is checked too, and written as image/svg+xml", async () => {
    for (const label of ["image/svg", "IMAGE/SVG+XML", "image/svg+xml; charset=utf-8"]) {
      const relabel = (svg: string) =>
        JSON.parse(
          JSON.stringify(layeredAnswer(svg)).replace(
            '"mime_type":"image/svg+xml"',
            `"mime_type":${JSON.stringify(label)}`,
          ),
        );
      serveLayered(relabel(LAYERED_SVG("<script>alert(1)</script>")));
      await expect(
        geminiProvider.generate(NB3, { prompt: "x", format: "svg" }, "k"),
        `GEMINI_SVG_LABEL_CHECKED_${label}`,
      ).rejects.toThrow(/not static \(it contains a <script> element\)/);
      serveLayered(relabel(LAYERED_SVG()));
      const result = await geminiProvider.generate(NB3, { prompt: "x", format: "svg" }, "k");
      expect(result.images[0].mime, `GEMINI_SVG_LABEL_NORMALISED_${label}`).toBe("image/svg+xml");
    }
  });

  test("its raster layers are re-encoded, and a dropped credential is stated (#5857)", async () => {
    const layer = grainPng(160, 160, [{ type: "caBX", data: new Uint8Array([1, 2, 3]) }]);
    const raster = `<image href="data:image/png;base64,${Buffer.from(layer).toString("base64")}"/>`;
    serveLayered(layeredAnswer(LAYERED_SVG(raster)));
    const result = await geminiProvider.generate(NB3, { prompt: "x", format: "svg" }, "k");
    const svg = Buffer.from(result.images[0].data).toString();
    const [written] = rasterLayers(svg);
    expect(written.type, "GEMINI_SVG_RASTER_REENCODED").toBe("webp");
    expect(Buffer.from(written.base64, "base64").byteLength).toBeLessThan(layer.byteLength);
    expect(svg, "GEMINI_SVG_PROVENANCE").toMatch(
      /<metadata>Generated by an AI image model \(Google gemini-nano-banana-3\) through brain image on \d{4}-\d{2}-\d{2}\./,
    );
    expect(svg, "the web font is still embedded").toContain(
      `url(data:font/woff2;base64,${LAYERED_FONT})`,
    );
    expect(staticSvgProblem(svg)).toBeUndefined();
    expect(result.note, "GEMINI_SVG_RASTER_NOTE").toMatch(/^embedded images re-encoded: /);
  });

  test("a font that cannot be fetched is dropped and named, and the SVG is kept", async () => {
    const calls = serveLayered(layeredAnswer(LAYERED_SVG()));
    const served = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith("https://fonts.")
        ? new Response("unavailable", { status: 503 })
        : served(input, init)) as typeof fetch;
    const result = await geminiProvider.generate(NB3, { prompt: "x", format: "svg" }, "k");
    const svg = Buffer.from(result.images[0].data).toString();
    expect(svg).not.toContain("@import");
    expect(result.note, "GEMINI_SVG_FONT_DROPPED_NOTE").toMatch(
      /web font not embedded.*Montserrat.*503/,
    );
    expect(calls).toHaveLength(1);
  });

  test("a direct caller is refused SVG on a model without it, or with transparency", async () => {
    for (const [model, req] of [
      ["gemini-3.1-flash-image", { prompt: "x", format: "svg" }],
      [NB3, { prompt: "x", format: "svg", transparent: true }],
    ] as const) {
      const calls = serveLayered(layeredAnswer(LAYERED_SVG()));
      await expect(
        geminiProvider.generate(model, req, "k"),
        `GEMINI_SVG_REFUSED_${model}`,
      ).rejects.toThrow(/SVG/);
      expect(calls).toHaveLength(0);
    }
  });
});

describe("gemini provider — thinking level (#5783)", () => {
  const NB3 = "gemini-nano-banana-3";
  const answer = {
    steps: [
      { type: "model_output", content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }] },
    ],
  };

  test("a stated level is sent as generation_config.thinking_level", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(NB3, { prompt: "x", thinking: "high" }, "k");
    expect(
      JSON.parse(calls[0].init.body as string).generation_config,
      "GEMINI_THINKING_SENT",
    ).toEqual({
      thinking_level: "high",
    });
  });

  test("unset, no generation_config is sent and the API default stays", async () => {
    const calls = stub(answer);
    await geminiProvider.generate(NB3, { prompt: "x" }, "k");
    expect(JSON.parse(calls[0].init.body as string), "GEMINI_THINKING_UNSET").not.toHaveProperty(
      "generation_config",
    );
  });

  test("a direct caller asking a model for a level it lacks is refused before any request", async () => {
    for (const [model, thinking] of [
      ["gemini-3.1-flash-image", "medium"],
      ["gemini-3.1-flash-lite-image", "medium"],
      ["gemini-3-pro-image", "high"],
    ] as const) {
      const calls = stub(answer);
      await expect(
        geminiProvider.generate(model, { prompt: "x", thinking }, "k"),
        `GEMINI_THINKING_REFUSED_${model}`,
      ).rejects.toThrow(/does not take thinking level/);
      expect(calls).toHaveLength(0);
    }
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    await expect(
      openaiProvider.generate("gpt-image-2.6-sunburst", { prompt: "x", thinking: "high" }, "k"),
      "OPENAI_THINKING_REFUSED",
    ).rejects.toThrow(/does not take a thinking level/);
    expect(calls).toHaveLength(0);
  });

  test("the level lists match Google's table", () => {
    const levels = Object.fromEntries(
      [...openaiProvider.models, ...geminiProvider.models].map((m) => [m.id, m.thinkingLevels]),
    );
    expect(levels).toMatchObject({
      [NB3]: ["minimal", "medium", "high"],
      "gemini-3.1-flash-image": ["minimal", "high"],
      "gemini-3.1-flash-lite-image": ["minimal", "high"],
      "gemini-3-pro-image": [],
      "gpt-image-2.6-sunburst": [],
    });
  });
});

describe("gemini provider — every image an interaction returns (#5782)", () => {
  const NB3 = "gemini-nano-banana-3";
  const SVG_DOC = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const image = (text: string, mime = "image/png") => ({
    type: "image",
    data: b64(text),
    mime_type: mime,
  });
  const decoded = (images: { data: Uint8Array; mime: string }[]) =>
    images.map((i) => [Buffer.from(i.data).toString(), i.mime]);
  // 1,000 input tokens, 760 text and 200 thinking tokens at $7.50/M, and
  // 2,240 image tokens at $30/M.
  const usage = {
    total_input_tokens: 1000,
    total_output_tokens: 3000,
    total_thought_tokens: 200,
    output_tokens_by_modality: [
      { modality: "image", tokens: 2240 },
      { modality: "text", tokens: 760 },
    ],
  };
  const usageUsd = (1000 * 1.5 + 960 * 7.5 + 2240 * 30) / 1_000_000;

  test("a flat image wins over steps and retains the supplied type and commentary", async () => {
    stub({
      output_image: { data: b64("final"), mime_type: "image/webp" },
      output_text: "harbour",
      steps: [{ content: [image("preview")] }],
    });
    const result = await geminiProvider.generate(NB3, { prompt: "Ithaca" }, "k");
    expect(decoded(result.images)).toEqual([["final", "image/webp"]]);
    expect(result.note).toBe("harbour");
  });

  test("only answer steps supply nonempty images and commentary in order", async () => {
    const steps = [
      ...["processing_call", "processing_result", "thought"].map((type) => ({
        type,
        content: [image("draft"), { type: "text", text: "draft" }],
      })),
      { content: [{ type: "image", data: b64("first") }, { type: "text", text: "at" }, image("")] },
      {
        type: "model_output",
        content: [
          { type: "other", data: b64("omit"), text: "omit" },
          { type: "text", text: "" },
          { type: "text", text: "sea" },
          image("last"),
        ],
      },
    ];
    for (const output_text of [undefined, "Ithaca"]) {
      stub({ steps, output_text, output_image: { data: "" } });
      const result = await geminiProvider.generate(NB3, { prompt: "Ithaca" }, "k");
      expect(decoded(result.images)).toEqual([
        ["first", "image/jpeg"],
        ["last", "image/png"],
      ]);
      expect(result.note).toBe(output_text ?? "at sea");
    }
  });

  test("a refusal combines status, messages, fallback codes and answer text", async () => {
    stub({
      status: "failed",
      errors: [{ message: "first", code: "A" }, {}, { code: "B" }],
      steps: [{ content: [{ type: "text", text: "no result" }] }],
    });
    await expect(geminiProvider.generate(NB3, { prompt: "Ithaca" }, "k")).rejects.toMatchObject({
      opts: { retryable: false },
      message: "Gemini returned no image (status: failed) — first; B — model said: no result",
    });
  });

  test("three image blocks across the model_output steps come back in order", async () => {
    stub({
      steps: [
        { type: "model_output", content: [image("layer-1"), { type: "text", text: "the sky" }] },
        { type: "model_output", content: [image("layer-2"), image("layer-3")] },
      ],
      usage,
    });
    const result = await geminiProvider.generate(NB3, { prompt: "split the loom" }, "k");
    expect(decoded(result.images), "GEMINI_MULTI_IMAGE_ORDER").toEqual([
      ["layer-1", "image/png"],
      ["layer-2", "image/png"],
      ["layer-3", "image/png"],
    ]);
    expect(result.note).toBe("the sky");
  });

  test("an SVG and its PNG preview keep their own mime types", async () => {
    stub({
      steps: [
        {
          type: "model_output",
          content: [image(SVG_DOC, "image/svg+xml"), image("preview", "image/png")],
        },
      ],
    });
    const result = await geminiProvider.generate(NB3, { prompt: "the Ithaca crest" }, "k");
    expect(decoded(result.images), "GEMINI_MULTI_IMAGE_MIMES").toEqual([
      [SVG_DOC, "image/svg+xml"],
      ["preview", "image/png"],
    ]);
  });

  test("an image inside a thought step is never returned", async () => {
    stub({
      steps: [
        { type: "thought", content: [image("draft")] },
        { type: "model_output", content: [image("final")] },
      ],
    });
    const result = await geminiProvider.generate(NB3, { prompt: "x" }, "k");
    expect(decoded(result.images), "GEMINI_THOUGHT_IMAGE_DROPPED").toEqual([
      ["final", "image/png"],
    ]);
  });

  test("a thought image alone is a refusal, not an answer", async () => {
    stub({ steps: [{ type: "thought", content: [image("draft")] }] });
    await expect(geminiProvider.generate(NB3, { prompt: "x" }, "k")).rejects.toThrow(/no image/);
  });

  test("a multi-image answer is priced from the reported tokens", async () => {
    stub({ steps: [{ type: "model_output", content: [image("a"), image("b")] }], usage });
    const result = await geminiProvider.generate(NB3, { prompt: "x", resolution: "4K" }, "k");
    expect(result.costUsd, "GEMINI_MULTI_IMAGE_COST").toBeCloseTo(usageUsd, 10);
    expect(result.costIsEstimate).toBe(true);
  });

  test("a multi-image answer without reported tokens has an unknown cost, not a per-image guess", async () => {
    for (const reported of [undefined, { total_input_tokens: 10, total_output_tokens: 20 }]) {
      stub({
        steps: [{ type: "model_output", content: [image("a"), image("b")] }],
        usage: reported,
      });
      const result = await geminiProvider.generate(NB3, { prompt: "x" }, "k");
      expect(result.costUsd, "GEMINI_MULTI_IMAGE_COST_UNKNOWN").toBeUndefined();
    }
  });

  test("a single image is priced from complete reported tokens, thinking included (#5783)", async () => {
    // Measured live on 2026-12-10: one 1K image at --thinking high.
    const high = {
      total_input_tokens: 13,
      total_output_tokens: 1120,
      total_thought_tokens: 1639,
      output_tokens_by_modality: [{ modality: "image", tokens: 1120 }],
    };
    stub({ steps: [{ type: "model_output", content: [image("one")] }], usage: high });
    const result = await geminiProvider.generate(NB3, { prompt: "x", thinking: "high" }, "k");
    expect(result.costUsd, "GEMINI_SINGLE_COST_FROM_USAGE").toBeCloseTo(
      (13 * 1.5 + 1639 * 7.5 + 1120 * 30) / 1_000_000,
      10,
    );
  });

  test("a single image without complete tokens keeps its per-image price", async () => {
    for (const reported of [undefined, { total_input_tokens: 13 }]) {
      stub({ steps: [{ type: "model_output", content: [image("one")] }], usage: reported });
      const result = await geminiProvider.generate(NB3, { prompt: "x", resolution: "2K" }, "k");
      expect(result.images).toHaveLength(1);
      expect(result.costUsd, "GEMINI_SINGLE_COST_FALLBACK").toBe(0.0504);
    }
  });

  test("usage sums multiple image buckets and ignores unrelated modalities", () => {
    const split = {
      total_input_tokens: 1000,
      total_output_tokens: 3000,
      total_thought_tokens: 1000,
      output_tokens_by_modality: [
        { modality: "image", tokens: 1000 },
        null,
        { modality: "text", tokens: 1000 },
        { modality: "image", tokens: 1000 },
      ],
    };
    expect(geminiCostFromUsage(NB3, split)).toBeCloseTo(0.0765, 10);
    expect(geminiCostFromUsage(NB3, { ...split, total_thought_tokens: "1000" })).toBeCloseTo(
      0.069,
      10,
    );
    for (const bad of [null, undefined, "0"]) {
      expect(geminiCostFromUsage(NB3, { ...split, total_output_tokens: bad })).toBeUndefined();
      expect(geminiCostFromUsage(NB3, { ...split, total_input_tokens: bad })).toBeUndefined();
      expect(
        geminiCostFromUsage(NB3, { ...split, output_tokens_by_modality: bad }),
      ).toBeUndefined();
    }
  });

  test("the token price needs every count it uses, and a model with no rate has none", () => {
    expect(geminiCostFromUsage(NB3, usage)).toBeCloseTo(usageUsd, 10);
    expect(geminiCostFromUsage(NB3, { ...usage, total_thought_tokens: undefined })).toBeCloseTo(
      (1000 * 1.5 + 760 * 7.5 + 2240 * 30) / 1_000_000,
      10,
    );
    expect(geminiCostFromUsage(NB3, { ...usage, total_input_tokens: undefined })).toBeUndefined();
    expect(
      geminiCostFromUsage(NB3, {
        ...usage,
        output_tokens_by_modality: [{ modality: "image", tokens: "2240" }],
      }),
    ).toBeUndefined();
    expect(geminiCostFromUsage("gemini-3.1-flash-image", usage)).toBeUndefined();
    expect(geminiCostFromUsage(NB3, null)).toBeUndefined();
  });
});

describe("providers — markup layer guards for a direct caller (#3785)", () => {
  const layer = (data = png(64, 64)): ImageInput => ({
    data,
    mime: "image/png",
    label: "notes.png",
  });
  const base = (): ImageInput => ({ data: png(64, 64), mime: "image/png", label: "ithaca.png" });

  const overLimit = new Uint8Array(50 * 1024 * 1024 + 1);
  overLimit.set(png(4096, 4096));

  test("markup checks file size and both pixel budgets before dimension matching", () => {
    const pixels = layer(png(4096, 4096));
    const data = overLimit;
    expect(markupProblem(layer(data.subarray(0, -1)), pixels)).toBeNull();
    expect(markupProblem(layer(data), pixels)).toContain("notes.png is 52428801 bytes");
    const large = png(4097, 4096);
    expect(markupProblem(layer(large), base())).toContain(
      "notes.png is 4097x4096, over the 16,777,216-pixel limit",
    );
    expect(markupProblem(layer(), { ...base(), data: large })).toContain(
      "ithaca.png is 4097x4096, over the 16,777,216-pixel limit",
    );
    for (const [w, h] of [
      [32, 64],
      [64, 32],
    ]) {
      expect(markupProblem(layer(png(w, h)), base())).toContain(
        `notes.png is ${w}x${h} but ithaca.png is 64x64`,
      );
    }
  });

  test("markup reads alpha and displayed dimensions from the header", () => {
    const first = { data: webp(1025, 256), mime: "image/webp" };
    for (const opts of [{ colorType: 4 }, { colorType: 6 }, { colorType: 2, trns: true }])
      expect(markupProblem(layer(png(1025, 256, opts)), first)).toBeNull();
    const rgb = png(1025, 256, { colorType: 2 });
    const late = png(1025, 256, { colorType: 2, trns: true }).subarray(33, 51);
    // A transparency chunk after IDAT cannot supply alpha.
    expect(
      markupProblem(layer(Buffer.concat([rgb.subarray(0, -12), late, rgb.subarray(-12)])), first),
    ).toContain("no alpha channel");
    expect(markupProblem(layer(jpeg(64, 64)), base())).toContain("notes.png is not a PNG");
    expect(markupProblem(layer(png(64, 64).slice(0, 32)), base())).toContain(
      "notes.png has no readable PNG header",
    );
    expect(markupProblem(layer(), { data: new Uint8Array(), mime: "image/png" })).toContain(
      "width and height of the first --ref image",
    );
    expect(markupProblem(layer(), undefined)).toContain("add one with --ref");
  });

  test("OpenAI sends the markup part beside the first image", async () => {
    const calls = stub({ data: [{ b64_json: PNG_B64 }] });
    const markup = layer(png(64, 64, { colorType: 4 }));
    await openaiProvider.generate(SUNBURST, { prompt: "x", references: [base()], markup }, "k");
    const form = calls[0].init.body as FormData;
    expect(form.get("markup"), "IMAGE_MARKUP_PROVIDER_PART").toBeInstanceOf(Blob);
    const file = form.get("markup") as File;
    expect([file.name, file.type]).toEqual(["markup.png", "image/png"]);
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([...markup.data]);
    expect(form.get("mask")).toBeNull();
  });

  const refused: [string, Parameters<typeof openaiProvider.generate>[1], RegExp][] = [
    ["a mask", { prompt: "x", references: [base()], markup: layer(), mask: layer() }, /exclusive/],
    [
      "mismatched dimensions",
      { prompt: "x", references: [base()], markup: layer(png(64, 32)) },
      /must match/,
    ],
    [
      "a layer over 50 MB",
      { prompt: "x", references: [layer(png(4096, 4096))], markup: layer(overLimit) },
      /50 MB/,
    ],
  ];
  for (const [label, req, said] of refused) {
    test(`OpenAI refuses markup with ${label} without a request`, async () => {
      const calls = stub({ data: [{ b64_json: PNG_B64 }] });
      const err = await openaiProvider.generate(SUNBURST, req, "k").catch((e) => e);
      expect(err).toBeInstanceOf(ImageProviderError);
      expect((err as Error).message).toMatch(said);
      expect(calls, "IMAGE_MARKUP_PROVIDER_REFUSED").toHaveLength(0);
    });
  }

  test("Gemini refuses a markup layer instead of ignoring it", async () => {
    const calls = stub({});
    const err = await geminiProvider
      .generate("gemini-3-pro-image", { prompt: "x", references: [base()], markup: layer() }, "k")
      .catch((e) => e);
    expect(err).toBeInstanceOf(ImageProviderError);
    expect(calls, "IMAGE_MARKUP_GEMINI_PROVIDER").toHaveLength(0);
  });
});

describe.serial("provider answers are read within a deadline and a byte cap (#5252)", () => {
  // Exercise the real ten-minute provider budget with a controlled clock.
  const TIMEOUT_MS = 600_000;
  const FIRST_BYTES = 16;
  const MAX_BYTES = 4096;
  const originalCap = PROVIDER_RESPONSE_LIMITS.maxBytes;
  const env = { openai: process.env.OPENAI_BASE_URL, gemini: process.env.GEMINI_BASE_URL };
  type Served = {
    cancelled: boolean;
    finished: boolean;
    settled: Promise<void>;
    release: () => void;
  };
  let served: Served[] = [];
  let mode: "stall" | "large" = "stall";
  let server: ReturnType<typeof Bun.serve>;

  /** Keep a valid response open until cancellation or teardown. */
  function answer(first: number): ReadableStream<Uint8Array> {
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        data: [{ b64_json: PNG_B64 }],
        output_image: { data: PNG_B64 },
        pad: "o".repeat(2 * MAX_BYTES),
      }),
    );
    const settled = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const record: Served = {
      release: held.resolve,
      cancelled: false,
      finished: false,
      settled: settled.promise,
    };
    served.push(record);
    let sentFirst = false;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sentFirst) {
          sentFirst = true;
          controller.enqueue(bytes.subarray(0, first));
          return;
        }
        await held.promise;
        if (record.cancelled) return;
        controller.enqueue(bytes.subarray(first));
        record.finished = true;
        controller.close();
        settled.resolve();
      },
      cancel() {
        record.cancelled = true;
        record.release();
        settled.resolve();
      },
    });
  }

  beforeEach(() => {
    served = [];
    PROVIDER_RESPONSE_LIMITS.maxBytes = MAX_BYTES;
    globalThis.fetch = realFetch;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(answer(mode === "stall" ? FIRST_BYTES : MAX_BYTES + 1), {
          headers: { "Content-Type": "application/json" },
        }),
    });
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.GEMINI_BASE_URL = `http://127.0.0.1:${server.port}/v1beta`;
  });
  afterEach(() => {
    for (const response of served) response.release();
    server.stop(true);
    PROVIDER_RESPONSE_LIMITS.maxBytes = originalCap;
    for (const [name, value] of [
      ["OPENAI_BASE_URL", env.openai],
      ["GEMINI_BASE_URL", env.gemini],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const calls = {
    "openai generation": () => openaiProvider.generate(SUNBURST, { prompt: "a cat" }, "sk"),
    "openai edit": () =>
      openaiProvider.generate(SUNBURST, { prompt: "a cat", references: [ref()] }, "sk"),
    "gemini generation": () =>
      geminiProvider.generate("gemini-3.1-flash-image", { prompt: "a cat" }, "goog"),
  };
  const prefix = (name: string) => (name.startsWith("openai") ? "OpenAI" : "Gemini");
  const failure = (promise: Promise<unknown>) =>
    promise.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof ImageProviderError
          ? `${error.message} retryable=${error.opts.retryable}`
          : `unexpected ${String(error)}`,
    );

  test.each(Object.keys(calls) as Array<keyof typeof calls>)(
    "%s: an answer that stalls mid-body fails at the deadline and is cancelled",
    async (name) => {
      mode = "stall";
      const reading = Promise.withResolvers<AbortSignal>();
      const spies: Array<{ mockRestore(): void }> = [];
      // Wait until the provider has consumed the whole prefix and has a
      // read outstanding. A loopback transport can split that prefix.
      globalThis.fetch = (async (input, init) => {
        const response = await realFetch(input, init);
        const stream = response.body!;
        const reader = stream.getReader();
        const read = reader.read.bind(reader);
        let received = 0;
        const readSpy = spyOn(reader, "read").mockImplementation(async () => {
          const pending = read();
          if (received === FIRST_BYTES) reading.resolve(init!.signal!);
          const chunk = await pending;
          if (chunk.done) return { done: true, value: undefined } as const;
          received += chunk.value.byteLength;
          return chunk;
        });
        spies.push(readSpy, spyOn(stream, "getReader").mockReturnValue(reader));
        return response;
      }) as typeof fetch;
      jest.useFakeTimers({ now: new Date("2026-07-12T12:00:00Z") });
      try {
        const result = failure(calls[name]());
        const signal = await Promise.race([reading.promise, result]);
        if (typeof signal === "string") throw new Error(signal);
        jest.advanceTimersByTime(TIMEOUT_MS - 1);
        expect(signal.aborted).toBe(false);
        jest.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
        expect(await result, `${name}_STALLED_ANSWER_TIMES_OUT`).toBe(
          `${prefix(name)}: response not complete within ${TIMEOUT_MS} ms retryable=true`,
        );
      } finally {
        jest.useRealTimers();
        for (const spy of spies) spy.mockRestore();
      }
      await served[0]!.settled;
      expect(
        { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
        `${name}_STALLED_ANSWER_CANCELLED`,
      ).toEqual({ cancelled: true, finished: false });
    },
  );

  test("separate chunks share the exact byte cap even for an error response", async () => {
    for (const status of [200, 500]) {
      for (const extra of [0, 1]) {
        const body = JSON.stringify({
          data: [{ b64_json: PNG_B64 }],
          error: { message: "busy" },
        }).padEnd(MAX_BYTES + extra);
        globalThis.fetch = (async (_input: string | URL | Request) =>
          new Response(
            new ReadableStream({
              start(controller) {
                const bytes = new TextEncoder().encode(body);
                controller.enqueue(bytes.subarray(0, 1024));
                controller.enqueue(bytes.subarray(1024));
                controller.close();
              },
            }),
            { status },
          )) as typeof fetch;
        const outcome = await failure(calls["openai generation"]());
        const within = status === 200 ? "resolved" : "OpenAI: busy retryable=true";
        expect(outcome).toBe(
          extra ? "OpenAI: response body exceeds 4096 bytes retryable=false" : within,
        );
      }
    }
  });

  test.each(Object.keys(calls) as Array<keyof typeof calls>)(
    "%s: an answer past the byte cap is refused as it arrives and cancelled",
    async (name) => {
      mode = "large";
      expect(await failure(calls[name]()), `${name}_OVERSIZED_ANSWER_REFUSED`).toBe(
        `${prefix(name)}: response body exceeds ${MAX_BYTES} bytes retryable=false`,
      );
      await served[0]!.settled;
      expect(
        { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
        `${name}_OVERSIZED_ANSWER_CANCELLED`,
      ).toEqual({ cancelled: true, finished: false });
    },
  );
});

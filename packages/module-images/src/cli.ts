import { existsSync, readFileSync } from "fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "path";

import {
  SCRATCH_DIR,
  WriteRefusedError,
  assertScratchWritable,
  isInScratch,
  isWriteRefusal,
  pruneScratch,
  brainRelativeArgument,
  resolveWritable,
  safeResolve,
  scratchName,
  writeFileSafely,
  writeScratchFile,
} from "@schlessera/brain/module";
import type { CommandContext, CommandModule } from "@schlessera/brain";

import type { ImagesConfig } from "./module.js";
import { availableModels, providerFor, PROVIDERS } from "./providers/index.js";
import {
  isWithheldKey,
  providerUnavailableNotice,
} from "@schlessera/brain-common/internal/provider-unavailable";
import {
  PROVIDER_RELAY_PLACEHOLDER,
  providerCredential,
  relayedKey,
} from "@schlessera/brain-common/internal/provider-relay";
import { estimateGeminiCost, GROUNDING_USD_PER_SEARCH } from "./providers/gemini.js";
import {
  estimateOpenAiOutputCost,
  openAiRequestQuality,
  openAiRequestSize,
} from "./providers/openai.js";
import { markupProblem } from "./markup.js";
import { isRetiredModel, retiredModelMessage } from "./retired.js";
import { route, type RoutingDecision } from "./routing.js";
import { VIDEO_MIME_BY_EXTENSION } from "./video.js";
import {
  estimateUpscaleCost,
  MAX_UPSCALE_INPUTS,
  UPSCALE_MODEL,
  UPSCALE_RESOLUTIONS,
  upscaleOutputName,
  upscaleProblem,
  type UpscaleResolution,
} from "./upscale.js";
import {
  GIF_FRAME_COUNT,
  GIF_FRAME_DURATION_MS,
  IMAGE_COMPLEXITIES,
  IMAGE_FORMATS,
  IMAGE_QUALITIES,
  IMAGE_RESOLUTIONS,
  IMAGE_THINKING_LEVELS,
  ImageProviderError,
  mimeExtension,
  type ImageComplexity,
  type ImageInput,
  type ImageQuality,
  type ImageRequest,
  type ImageResolution,
  type ImageThinkingLevel,
  type Grounding,
  type ModelCapabilities,
  type Provider,
} from "./types.js";

const FORMATS = IMAGE_FORMATS;

/** A whole number within an inclusive range, or why not. */
function wholeInRange(
  flag: string,
  raw: string,
  range: { min: number; max: number },
): number | string {
  const n = Number(raw);
  return /^\d+$/.test(raw) && n >= range.min && n <= range.max
    ? n
    : `${flag} must be a whole number from ${range.min} to ${range.max} (got "${raw}")`;
}

/** A per-image price, or the honest absence of one. */
const price = (usd: number | null) => (usd === null ? "cost unknown" : `~$${usd.toFixed(3)}`);

const HELP = `brain image — generate and edit images, routed by capability

  image "<prompt>"                 Generate an image
  image models                     List available models and what each is for
  image upscale --ref <path>       Upscale 1-14 images with Nano Banana 3 to --resolution
                                   2K (default), 4K or 8K; each is written beside its image
                                   as <name>-<tier>.png. No prompt. Takes only --ref,
                                   --resolution, --out (one --ref), --scratch and --dry-run.
                                   8K needs an input of 2K or more: upscale to 2K first.
                                   Each output must be distinct from all inputs and other
                                   outputs. --out gets the returned format’s extension.

Output:
  --out <path>            Where to write, repo-relative. Default: <imagesDir>/<slug>-<date>.<ext>
  --scratch               Write to the brain's scratch area instead (.brain/scratch/): for a
                          draft that should not become part of the brain. Never committed;
                          pruned after 7 days or past 1 GB.
  --format png|jpeg|webp|gif|svg
                          Default: png on Nano Banana 3 and OpenAI; the other
                          Gemini models serve JPEG only. gif is an
                          animated GIF from GPT Image 2.6 only; it needs GIF preview
                          access on the OpenAI organization, takes no --mask or
                          --transparent, and a dry run cannot price it.
                          svg is a layered SVG from Nano Banana 3 (editable text and
                          groups, plus a PNG preview written beside it; it may layer
                          a --ref) or a static SVG from GPT Image 2.6 (new images
                          only). No --mask or --transparent. Web fonts are embedded;
                          an SVG with scripts, event handlers or other outside
                          references is refused and not written. Cost unknown in a
                          dry run

Animation (--format gif only):
  --frames <n>            2-16 frames. Default: the API's, 9
  --frame-duration <ms>   20-2000 ms per frame. Default: the API's, 200

Shape (--aspect and --resolution work on every model):
  --aspect <W:H>          1:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9 on Gemini, plus
                          1:4 4:1 1:8 8:1 on Nano Banana 3; any ratio up to 3:1 on
                          OpenAI, where it becomes exact pixels
  --resolution <r>        512px | 1K | 2K | 4K | 8K. Nano Banana 3 takes 1K-8K and is
                          the only model with 8K; 512px goes to another model
  --size <WxH>            Exact pixels — OpenAI only (16px grid, max edge 3840,
                          0.65-8.3MP). Requesting one routes away from Gemini.
  --quality <q>           low | medium | high | xhigh | max | auto (OpenAI; sent as given).
                          Stating one routes to OpenAI. Default on OpenAI: max, the
                          highest and most expensive tier
  --complexity <c>        low | medium | high — how much GPT Image 2.6 plans before it
                          renders (no separate fee). Default on 2.6: high. Refused on
                          any other model
  --thinking <t>          minimal | medium | high — how long a Gemini model thinks before
                          it renders. Nano Banana 3 takes all three (API default medium),
                          the 3.1 Flash models minimal or high. minimal is the fastest;
                          high suits dense layouts and layer splits. Unset: the API's
                          default
  --transparent           Transparent background: png on Nano Banana 3, png or webp on
                          OpenAI; stays on the selected model

Editing:
  --ref <path>            Reference image, or a video clip (.mp4, .mov, .webm) on Nano
                          Banana 3 and the 3.1 Flash models. Repeatable. Clips beyond
                          the shared 12 MiB inline budget are uploaded separately.
                          If cleanup fails, Google deletes the upload after 48 hours.
  --mask <path>           PNG matching the first --ref. At least one pixel must be fully
                          transparent to mark what may change. Nano Banana 3 uses a hard
                          mask (base 512x512 to 2048x2048, at most 8:1). OpenAI uses alpha.
  --markup <path>         Annotation layer: a transparent PNG the exact size of the first
                          --ref, whose circles, arrows and notes guide the edit. Needs a
                          --ref, excludes --mask. Nano Banana 3 reads it as a second
                          image; GPT Image 2.6 and 2.5 take it as markup (no fee)

Nano Banana 3 prompts (see the image-gen skill for full recipes):
  Raster layers           Name 3-6 layers in the prompt with --ref and --thinking high.
                          Omit --transparent to keep the repainted background first.
                          For editable text and groups, use --format svg instead.
  Cutouts                 Ask for one PNG per subject with --ref and --transparent.
                          Multiple images are written in answer order, with -2, -3,
                          etc. before each additional file's extension.
  Instance segmentation   Ask for a distinct flat colour per object on black. Use
                          --ref and --thinking high.
  Depth and normal maps   Specify the depth scale or camera-space RGB encoding
                          alongside --ref. Treat the results as estimates.
  Colour and text         Hex colours and named fonts are approximate. Check each
                          translation and the layout against the original.

Iterating (Gemini):
  --keep                  Store this answer at Google (up to 55 days on the paid tier, 1 on
                          the free one) so it can be continued; reports its interactionId.
                          Without it, the interaction is not stored (store: false)
  --continue <id>         Continue a kept interaction instead of sending the image again.
                          Add --keep to continue it again later. No --format svg

Grounding (Gemini):
  --search                Ground the image in Google Search: web search, plus image search
                          on Nano Banana 3 and 3.1 Flash. Not on Flash Lite, OpenAI or SVG.
                          Searches are free within Google's 5,000 a month, then $14 per
                          1,000; the output lists the searches and the suggestions Google
                          requires be shown

Routing:
  --provider openai|gemini    Pin a provider
  --model <id>                Pin a model, e.g. gpt-image-2.6-flare
  --text-in-image             The image is mostly type — poster, diagram, menu
  --characters                Recurring characters must stay consistent
  --no-watermark              Output must not carry SynthID
  --draft                     A quick throwaway illustration (gemini-3.1-flash-lite-image)
  --dry-run                   Decide and price it, write nothing

Routing is by capability. The default is gemini-nano-banana-3 for everything
it can serve, transparency, masks and markup included. GIF, WebP, an exact
pixel size, --quality, --complexity or --no-watermark goes to OpenAI,
led by gpt-image-2.6-sunburst; gpt-image-2.6-flare and the 2.5 pair are chosen
by --model or preferredModels.

--json envelope: { output, outputs, provider, model, costUsd, costIsEstimate, bytes, reason,
  note, renamed, interactionId, grounding }`;

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  repeated: Record<string, string[]>;
}

const BOOLEANS = new Set([
  "transparent",
  "dry-run",
  "text-in-image",
  "characters",
  "no-watermark",
  "draft",
  "json",
  "human",
  "scratch",
  "keep",
  "search",
]);
const REPEATABLE = new Set(["ref"]);

/** Modules parse their own args; core hands them through untouched. */
export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (BOOLEANS.has(name)) {
      flags[name] = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${name} requires a value`);
    }
    if (REPEATABLE.has(name)) (repeated[name] ??= []).push(value);
    else flags[name] = value;
  }
  return { positional, flags, repeated };
}

function slugify(prompt: string): string {
  return (
    prompt
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .split("-")
      .slice(0, 6)
      .join("-") || "image"
  );
}

function loadImage(root: string, rel: string): { abs: string; input: ImageInput } {
  const abs = safeResolve(root, brainRelativeArgument(root, rel));
  if (!abs) throw new Error(`Path escapes the brain root: ${rel}`);
  if (!existsSync(abs)) throw new Error(`No such file: ${rel}`);
  const ext = extname(abs).toLowerCase();
  // A video clip is a reference too, on the Gemini models that take one (#5790).
  const mime =
    VIDEO_MIME_BY_EXTENSION[ext] ??
    (ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
        ? "image/webp"
        : "image/png");
  return {
    abs,
    input: { data: new Uint8Array(readFileSync(abs)), mime, label: rel.split("/").pop() },
  };
}

function describe(decision: RoutingDecision): string {
  if (decision.kind === "resolved") {
    return `${decision.model.provider}/${decision.model.id} — ${decision.reason}`;
  }
  return decision.reason;
}

/**
 * The key for `provider`, or the relay placeholder when a worker reaches it
 * through the host's metered relay (#1673). Says why and returns undefined
 * when there is neither.
 */
function providerKey(provider: Provider): string | undefined {
  const apiKey =
    providerCredential(provider.apiKeyEnv) ??
    (relayedKey(provider.apiKeyEnv) ? PROVIDER_RELAY_PLACEHOLDER : undefined);
  if (!apiKey) {
    console.error(
      isWithheldKey(provider.apiKeyEnv)
        ? providerUnavailableNotice({
            provider: provider.id,
            capability: "image",
            key: provider.apiKeyEnv,
            degradedTo: null,
          })
        : `${provider.apiKeyEnv} is not set.`,
    );
  }
  return apiKey;
}

/**
 * What a grounded call adds to the price line (#5789): a range from free (inside
 * Google's monthly allowance) to the per-search price, or a plain statement
 * that grounding is not included when the searches were not reported.
 */
function groundingCostText(grounding: Grounding | undefined): string {
  if (!grounding) return "";
  const searches = grounding.searches;
  if (searches === null) return ", excluding Google Search grounding";
  const most = (searches * GROUNDING_USD_PER_SEARCH).toFixed(3);
  return ` + up to $${most} for ${searches} search${searches === 1 ? "" : "es"}`;
}

/** `rel` as the brain-relative, slash-separated path the UI opens a link by. */
function repoRelativePath(root: string, rel: string): string {
  return relative(root, resolve(root, rel)).split(sep).join("/");
}

/**
 * Match the name to the bytes, keeping an equivalent suffix such as .JPG.
 */
function outputName(rel: string, ext: string): string {
  return extname(rel).slice(1).toLowerCase().replace("jpg", "jpeg") === ext
    ? rel
    : rel.replace(/\.[^./\\]+$/, "") + "." + ext;
}

/** Follow directory aliases, but never a link at the entry we would replace. */
function writeTarget(root: string, rel: string): string | null {
  const parent = resolveWritable(root, dirname(rel));
  return parent ? join(parent, basename(rel)) : null;
}

/**
 * Writes each output name on its own terms: into scratch (asked for, or
 * resolved into it), through the scratch primitive; anywhere else, a write
 * that still never goes through a link. A generated scratch name refuses an
 * existing file; a name the caller chose (--out) is theirs to replace.
 * Refusals by design are reported and return false; a filesystem failure
 * (ENOSPC, ...) propagates as the internal error it is.
 */
function outputWriter(root: string, toScratch: boolean) {
  const wroteScratch = new Set<string>();
  const write = (rel: string, data: Uint8Array): boolean => {
    try {
      const resolved = resolveWritable(root, rel);
      if (isInScratch(root, rel) || (resolved !== null && isInScratch(root, resolved))) {
        wroteScratch.add(writeScratchFile(root, rel, data, { replace: !toScratch }));
        return true;
      }
      const target = writeTarget(root, rel);
      if (!target) throw new WriteRefusedError(`Output path is not inside the brain: ${rel}`);
      writeFileSafely(target, data);
      return true;
    } catch (error) {
      if (!isWriteRefusal(error)) throw error;
      console.error((error as Error).message);
      return false;
    }
  };
  return { write, wroteScratch };
}

/** The flags `brain image upscale` takes; any other is refused. */
const UPSCALE_FLAGS = new Set(["resolution", "out", "scratch", "dry-run", "json", "human"]);

/**
 * `brain image upscale --ref <path> [--ref …] [--resolution 2K|4K|8K]` (#5785):
 * each image upscaled by Nano Banana 3, written beside it as a PNG named for
 * the tier, unless --out or --scratch says otherwise. Everything is checked
 * from the file headers before anything is paid for.
 */
async function runUpscale(
  parsed: ParsedArgs,
  ctx: CommandContext<ImagesConfig>,
  models: ModelCapabilities[],
): Promise<number> {
  const refuse = (message: string) => {
    console.error(message);
    return 1;
  };
  if (parsed.positional.length > 1) {
    return refuse("brain image upscale takes no prompt: it keeps each image as it is, larger.");
  }
  const stray = Object.keys(parsed.flags).find((flag) => !UPSCALE_FLAGS.has(flag));
  if (stray) {
    return refuse(
      `--${stray} does not apply to upscale; it takes --ref, --resolution, --out, --scratch and --dry-run.`,
    );
  }
  const refs = parsed.repeated.ref ?? [];
  if (refs.length === 0 || refs.length > MAX_UPSCALE_INPUTS) {
    return refuse(
      `brain image upscale takes 1 to ${MAX_UPSCALE_INPUTS} --ref images; got ${refs.length}.`,
    );
  }
  const resolution = (parsed.flags.resolution ?? "2K") as string;
  if (!(UPSCALE_RESOLUTIONS as readonly string[]).includes(resolution)) {
    return refuse(
      `--resolution for upscale must be one of ${UPSCALE_RESOLUTIONS.join(", ")} (got "${resolution}")`,
    );
  }
  const tier = resolution as UpscaleResolution;
  if (parsed.flags.out !== undefined && parsed.flags.scratch === true) {
    return refuse("--out and --scratch are exclusive");
  }
  if (parsed.flags.out !== undefined && refs.length > 1) {
    return refuse(
      "--out names one file; with several --ref, each upscale is written beside its image.",
    );
  }
  const inputPaths = new Map<string, string>();
  let inputs: ImageInput[];
  try {
    inputs = refs.map((ref) => {
      const { abs, input } = loadImage(ctx.root, ref);
      inputPaths.set(abs, ref);
      return input;
    });
  } catch (error) {
    return refuse((error as Error).message);
  }
  for (const input of inputs) {
    const problem = upscaleProblem(input, tier);
    if (problem) return refuse(problem);
  }
  const model = models.find((m) => m.id === UPSCALE_MODEL);
  if (!model) {
    return refuse(
      `Upscaling needs ${UPSCALE_MODEL}: set GEMINI_API_KEY, or take it out of disabledModels.`,
    );
  }

  const toScratch = parsed.flags.scratch === true;
  const requested = refs.map((r) => {
    if (parsed.flags.out !== undefined) {
      return brainRelativeArgument(ctx.root, parsed.flags.out as string);
    }
    const rel = brainRelativeArgument(ctx.root, r);
    if (toScratch) {
      const stem = basename(rel).replace(/\.[^.]+$/, "");
      return `${SCRATCH_DIR}/${scratchName(slugify(`${stem} ${tier}`), "png")}`;
    }
    return upscaleOutputName(rel, tier);
  });
  // Gemini is asked for PNG. Check the names we expect to write before
  // paying, then repeat for the actual answer before writing any of it.
  function outputProblem(names: string[]): string | null {
    const firstFor = new Map<string, string>();
    for (const [i, rel] of names.entries()) {
      const abs = resolveWritable(ctx.root, rel);
      const target = writeTarget(ctx.root, rel);
      if (!abs || !target) return `Output path is not inside the brain: ${rel}`;
      const input = inputPaths.get(target) ?? inputPaths.get(abs);
      if (input !== undefined)
        return `${rel} would overwrite input ${input}; choose a different output.`;
      const earlier = firstFor.get(target);
      if (earlier !== undefined) {
        return `${earlier} and ${refs[i]} would both be written to ${rel}; upscale them in separate runs.`;
      }
      firstFor.set(target, refs[i]);
      if (isInScratch(ctx.root, rel) || isInScratch(ctx.root, abs)) {
        try {
          assertScratchWritable(ctx.root, abs);
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }
    }
    return null;
  }
  if (parsed.flags.out !== undefined && !resolveWritable(ctx.root, requested[0])) {
    return refuse(`Output path is not inside the brain: ${requested[0]}`);
  }
  const outputs = requested.map((rel) => outputName(rel, "png"));
  const problem = outputProblem(outputs);
  if (problem) return refuse(problem);
  const reason = `upscale: only ${UPSCALE_MODEL} upscales`;

  if (parsed.flags["dry-run"] === true) {
    const payload = {
      status: "dry-run",
      outputs: outputs.map((rel) => repoRelativePath(ctx.root, rel)),
      provider: model.provider,
      model: model.id,
      // The tier asked for is the most it bills; a small input reaches less.
      estimatedCostUsd: estimateUpscaleCost(inputs.length, tier),
      reason,
    };
    if (ctx.json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`Would upscale with ${model.id} to ${tier} — ${reason}`);
      console.log(
        `Would write ${payload.outputs.join(", ")} (at most ${price(payload.estimatedCostUsd)})`,
      );
    }
    return 0;
  }

  const provider = providerFor(model.provider);
  const apiKey = providerKey(provider);
  if (!apiKey) return 1;
  let result;
  try {
    result = await provider.generate(
      model.id,
      { prompt: "", references: inputs, upscale: true, resolution: tier },
      apiKey,
    );
  } catch (e) {
    const err = e as ImageProviderError;
    console.error(err.message);
    if (err.opts?.retryable) console.error("This one is worth retrying.");
    return 1;
  }
  // One output per input, in input order: anything else cannot be named.
  if (result.images.length !== inputs.length) {
    return refuse(
      `Gemini returned ${result.images.length} images for ${inputs.length} inputs; nothing was written.`,
    );
  }
  const names = result.images.map((image, i) =>
    outputName(requested[i], mimeExtension(image.mime)),
  );
  const conflict = outputProblem(names);
  if (conflict) return refuse(conflict);
  const { write, wroteScratch } = outputWriter(ctx.root, toScratch);
  const written: string[] = [];
  const renames: string[] = [];
  for (const [i, image] of result.images.entries()) {
    const rel = names[i];
    if (!write(rel, image.data)) return 1;
    written.push(repoRelativePath(ctx.root, rel));
    if (rel !== requested[i]) {
      renames.push(
        `${repoRelativePath(ctx.root, requested[i])} → ${written[i]} (model returned ${mimeExtension(image.mime)})`,
      );
    }
  }
  if (wroteScratch.size) pruneScratch(ctx.root, Date.now(), { pinnedPaths: wroteScratch });

  const payload = {
    output: written[0],
    outputs: written,
    provider: result.provider,
    model: result.model,
    costUsd: result.costUsd ?? null,
    costIsEstimate: result.costIsEstimate,
    bytes: result.images[0].data.byteLength,
    reason,
    note: result.note ?? null,
    renamed: renames.length ? renames.join("; ") : null,
  };
  if (ctx.json) console.log(JSON.stringify(payload, null, 2));
  else {
    const cost = result.costUsd !== undefined ? ` (~$${result.costUsd.toFixed(3)})` : "";
    console.log(`Wrote ${written.join(", ")} via ${result.provider}/${result.model}${cost}`);
    console.log(`  ${reason}`);
    if (payload.renamed) console.log(`  renamed: ${payload.renamed}`);
  }
  return 0;
}

export const imageCommand: CommandModule<ImagesConfig> = {
  summary: "Generate and edit images, routed between providers by capability",
  helpBlock: HELP,

  async run(argv: string[], ctx: CommandContext<ImagesConfig>): Promise<number> {
    let parsed: ParsedArgs;
    try {
      parsed = parseArgs(argv);
    } catch (e) {
      console.error((e as Error).message);
      return 1;
    }
    // ctx.config is the loader-validated block, typed by the module contract
    // (defaults already applied — no re-parse, no cast).
    const cfg = ctx.config;
    // A retired model in the config is a stale choice, not a harmless one: in
    // disabledModels it no longer hides anything, in preferredModels it no
    // longer picks anything. Say so rather than carry on with a policy the
    // user did not write.
    for (const key of ["disabledModels", "preferredModels"] as const) {
      const stale = (cfg[key] ?? []).find(isRetiredModel);
      if (stale) {
        console.error(retiredModelMessage(stale, `images module config ${key}`));
        return 1;
      }
    }
    const models = availableModels(cfg);

    if (parsed.positional[0] === "upscale") return runUpscale(parsed, ctx, models);

    if (parsed.positional[0] === "models") {
      const rows = models.map((m) => ({
        model: m.id,
        provider: m.provider,
        approxCostUsd1K: m.approxCostUsd1K,
        summary: m.summary,
      }));
      if (ctx.json) console.log(JSON.stringify({ models: rows }, null, 2));
      else if (rows.length === 0) {
        console.log("No image models available — set OPENAI_API_KEY or GEMINI_API_KEY.");
      } else {
        for (const r of rows) {
          console.log(
            `${r.model.padEnd(30)} ${`${price(r.approxCostUsd1K)}/image`.padEnd(18)} ${r.summary}`,
          );
        }
      }
      return 0;
    }

    const prompt = parsed.positional.join(" ").trim();
    if (!prompt) {
      console.error('Usage: brain image "<prompt>" [flags] — see `brain image --help`');
      return 1;
    }

    const quality = parsed.flags.quality as string | undefined;
    if (quality !== undefined && !(IMAGE_QUALITIES as readonly string[]).includes(quality)) {
      console.error(`--quality must be one of ${IMAGE_QUALITIES.join(", ")} (got "${quality}")`);
      return 1;
    }
    const complexity = parsed.flags.complexity as string | undefined;
    if (
      complexity !== undefined &&
      !(IMAGE_COMPLEXITIES as readonly string[]).includes(complexity)
    ) {
      console.error(
        `--complexity must be one of ${IMAGE_COMPLEXITIES.join(", ")} (got "${complexity}")`,
      );
      return 1;
    }
    const thinking = parsed.flags.thinking as string | undefined;
    if (
      thinking !== undefined &&
      !(IMAGE_THINKING_LEVELS as readonly string[]).includes(thinking)
    ) {
      console.error(
        `--thinking must be one of ${IMAGE_THINKING_LEVELS.join(", ")} (got "${thinking}")`,
      );
      return 1;
    }
    const resolution = parsed.flags.resolution as string | undefined;
    if (
      resolution !== undefined &&
      !(IMAGE_RESOLUTIONS as readonly string[]).includes(resolution)
    ) {
      console.error(
        `--resolution must be one of ${IMAGE_RESOLUTIONS.join(", ")} (got "${resolution}")`,
      );
      return 1;
    }
    const format = parsed.flags.format as string | undefined;
    if (format !== undefined && !(FORMATS as readonly string[]).includes(format)) {
      console.error(`--format must be one of ${FORMATS.join(", ")} (got "${format}")`);
      return 1;
    }
    // Frame settings are GIF settings: checked here, before routing or any
    // request, so a typo never reaches a paid call (#3783).
    const frameFlags = {
      frames: GIF_FRAME_COUNT,
      "frame-duration": GIF_FRAME_DURATION_MS,
    } as const;
    const frameValues: Partial<Record<keyof typeof frameFlags, number>> = {};
    for (const [flag, range] of Object.entries(frameFlags) as [
      keyof typeof frameFlags,
      { min: number; max: number },
    ][]) {
      const raw = parsed.flags[flag];
      if (raw === undefined) continue;
      if (format !== "gif") {
        console.error(`--${flag} applies to animated GIFs only; add --format gif`);
        return 1;
      }
      const value = wholeInRange(`--${flag}`, String(raw), range);
      if (typeof value === "string") {
        console.error(value);
        return 1;
      }
      frameValues[flag] = value;
    }

    let request: ImageRequest;
    try {
      request = {
        prompt,
        size: parsed.flags.size as string | undefined,
        aspect: parsed.flags.aspect as string | undefined,
        resolution: resolution as ImageResolution | undefined,
        quality: quality as ImageQuality | undefined,
        complexity: complexity as ImageComplexity | undefined,
        thinking: thinking as ImageThinkingLevel | undefined,
        keep: parsed.flags.keep === true,
        continueFrom: parsed.flags.continue as string | undefined,
        search: parsed.flags.search === true,
        format: format as ImageRequest["format"],
        frames: frameValues.frames,
        frameDurationMs: frameValues["frame-duration"],
        transparent: parsed.flags.transparent === true,
        references: (parsed.repeated.ref ?? []).map((r) => loadImage(ctx.root, r).input),
        mask: parsed.flags.mask
          ? loadImage(ctx.root, parsed.flags.mask as string).input
          : undefined,
        markup: parsed.flags.markup
          ? loadImage(ctx.root, parsed.flags.markup as string).input
          : undefined,
      };
    } catch (e) {
      console.error((e as Error).message);
      return 1;
    }
    // A markup layer is checked from the file headers before routing, so a
    // mismatched or flattened layer never reaches a paid call (#3785).
    if (request.markup) {
      const problem = request.mask
        ? "--markup and --mask are exclusive: the markup layer guides the whole edit. Drop one of them."
        : markupProblem(request.markup, request.references?.[0]);
      if (problem) {
        console.error(problem);
        return 1;
      }
    }

    const decision = route({
      request,
      available: models,
      pinnedProvider: parsed.flags.provider as "openai" | "gemini" | undefined,
      pinnedModel: parsed.flags.model as string | undefined,
      ...(cfg.preferredModels ? { preferredModels: cfg.preferredModels } : {}),
      intent: {
        textInImage: parsed.flags["text-in-image"] === true,
        characterConsistency: parsed.flags.characters === true,
        noWatermark: parsed.flags["no-watermark"] === true,
        draft: parsed.flags.draft === true,
      },
    });

    if (decision.kind === "impossible") {
      // In an agent worker the host may hold the keys back (#1666): name each provider it withheld.
      const pinned =
        (parsed.flags.provider as string | undefined) ??
        PROVIDERS.find((p) => p.models.some((m) => m.id === parsed.flags.model))?.id;
      const withheld = PROVIDERS.filter(
        (p) => isWithheldKey(p.apiKeyEnv) && (pinned ? p.id === pinned : models.length === 0),
      );
      console.error(
        withheld.length
          ? withheld
              .map((p) =>
                providerUnavailableNotice({
                  provider: p.id,
                  capability: "image",
                  key: p.apiKeyEnv,
                  degradedTo: null,
                }),
              )
              .join("\n")
          : decision.reason,
      );
      return 1;
    }
    if (decision.kind === "ambiguous") {
      const lines = decision.candidates.map(
        (m) => `  --model ${m.id.padEnd(30)} ${price(m.approxCostUsd1K)}  ${m.summary}`,
      );
      if (ctx.json) {
        console.log(
          JSON.stringify(
            { status: "ambiguous", reason: decision.reason, candidates: decision.candidates },
            null,
            2,
          ),
        );
      } else {
        console.error(`${decision.reason}\n\nPick one:\n${lines.join("\n")}`);
      }
      return 1;
    }

    const model = decision.model;
    // The extension follows the format the chosen model actually returns —
    // Gemini serves JPEG whatever the file is called, and writing those bytes
    // into a .png would be a lie that only shows up when something opens it.
    const ext = request.format ?? model.defaultFormat;
    if (parsed.flags.out !== undefined && parsed.flags.scratch === true) {
      console.error("--out and --scratch are exclusive");
      return 1;
    }
    // A draft's name is unique per run (scratchName): a chat link to an
    // earlier draft must keep showing that draft.
    const toScratch = parsed.flags.scratch === true;
    const outRel =
      (parsed.flags.out === undefined
        ? undefined
        : brainRelativeArgument(ctx.root, parsed.flags.out as string)) ??
      (toScratch
        ? `${SCRATCH_DIR}/${scratchName(slugify(prompt), ext)}`
        : `${cfg.imagesDir}/${slugify(prompt)}-${new Date().toISOString().slice(0, 10)}.${ext}`);
    const outAbs = resolveWritable(ctx.root, outRel);
    if (!outAbs) {
      console.error(`Output path is not inside the brain: ${outRel}`);
      return 1;
    }
    // Output into the scratch area (asked for, or resolved into it) is held
    // to the scratch rules (#310): gitignored, not redirected by a symlink.
    // Pre-flighted now, before the provider is paid; the write checks again,
    // because the rule and the directory can change while the request is out.
    const scratchOutput = isInScratch(ctx.root, outRel) || isInScratch(ctx.root, outAbs);
    if (scratchOutput) {
      try {
        assertScratchWritable(ctx.root, outAbs);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }
    const report = (abs: string) => relative(ctx.root, abs);

    if (parsed.flags["dry-run"] === true) {
      // The GPT Image models have no card price, but a quality (stated, or the
      // max default) and a size have a published output-token count; `auto`
      // or an unstated size stays unknown.
      // GIF has no published per-frame token count and SVG authoring has no
      // published rate here, so neither is ever priced.
      const estimatedCostUsd =
        request.format === "gif" || request.format === "svg"
          ? null
          : model.provider === "openai"
            ? (estimateOpenAiOutputCost(
                model.id,
                openAiRequestQuality(request),
                openAiRequestSize(request, model.id),
              ) ?? null)
            : (estimateGeminiCost(model.id, request.resolution) ?? model.approxCostUsd1K);
      const payload = {
        status: "dry-run",
        output: report(outAbs),
        provider: model.provider,
        model: model.id,
        estimatedCostUsd,
        // The searches are not known until the call; the estimate leaves them out.
        grounding: request.search ? { searches: null, costUsd: null } : null,
        reason: decision.reason,
      };
      if (ctx.json) console.log(JSON.stringify(payload, null, 2));
      else {
        const cost =
          request.format === "gif"
            ? "cost unknown — OpenAI publishes no per-frame token count for GIF"
            : request.format === "svg"
              ? model.provider === "gemini"
                ? "cost unknown — a layered SVG is billed by the tokens it takes"
                : "cost unknown — SVG authoring is billed at a rate not published here"
              : estimatedCostUsd === null && model.provider === "openai"
                ? "cost unknown — pass --size or --aspect (and a quality other than auto) to price it"
                : price(estimatedCostUsd);
        console.log(`Would use ${describe(decision)}`);
        const grounded = request.search ? ", excluding Google Search grounding" : "";
        console.log(`Would write ${payload.output} (${cost}${grounded})`);
      }
      return 0;
    }

    const provider = providerFor(model.provider);
    const apiKey = providerKey(provider);
    if (!apiKey) return 1;

    let result;
    try {
      result = await provider.generate(model.id, request, apiKey);
    } catch (e) {
      const err = e as ImageProviderError;
      console.error(err.message);
      if (err.opts?.retryable) console.error("This one is worth retrying.");
      return 1;
    }

    // What came back wins over what the filename claimed: a model may serve a
    // different format than the extension implies, and writing those bytes
    // under the wrong name only surfaces when something tries to open it.
    const [first, ...rest] = result.images;
    const actualExt = mimeExtension(first.mime);
    const finalRel = outputName(outRel, actualExt);
    let renamed: string | undefined;
    if (finalRel !== outRel) {
      renamed = `${report(outAbs)} → ${relative(ctx.root, resolve(ctx.root, finalRel))} (model returned ${actualExt})`;
    }

    // Every name the provider's answer produced (the corrected extension,
    // the `-2` siblings) is resolved and classified on its own: into scratch
    // (asked for, or resolved into it), the scratch primitive; anywhere else,
    // a write that still never goes through a link. A generated scratch name
    // refuses an existing file; a name the caller chose (--out) is theirs to
    // replace.
    // Refusals by design are reported and exit 1; a filesystem failure
    // (ENOSPC, ...) propagates as the internal error it is.
    const { write, wroteScratch } = outputWriter(ctx.root, toScratch);
    const repoRelative = (rel: string) => repoRelativePath(ctx.root, rel);
    if (!write(finalRel, first.data)) return 1;
    const written = [repoRelative(finalRel)];
    // Each sibling is named for its own bytes: an SVG's PNG preview is a .png
    // (#5782).
    for (const [i, extra] of rest.entries()) {
      const alt = finalRel.replace(/\.[^./\\]+$/, `-${i + 2}.${mimeExtension(extra.mime)}`);
      if (!write(alt, extra.data)) return 1;
      written.push(repoRelative(alt));
    }
    // This command's writes into scratch prune it, never the images it is
    // about to report (#1691).
    if (wroteScratch.size) pruneScratch(ctx.root, Date.now(), { pinnedPaths: wroteScratch });

    const payload = {
      output: written[0],
      outputs: written,
      provider: result.provider,
      model: result.model,
      costUsd: result.costUsd ?? null,
      costIsEstimate: result.costIsEstimate,
      bytes: first.data.byteLength,
      reason: decision.reason,
      note: result.note ?? null,
      renamed: renamed ?? null,
      interactionId: result.interactionId ?? null,
      // The searches are priced apart from the image: free within Google's
      // 5,000 a month, then $14 per 1,000. Unreported, the range is unknown (#5789).
      grounding: result.grounding
        ? {
            ...result.grounding,
            costUsd:
              result.grounding.searches === null
                ? null
                : { min: 0, max: result.grounding.searches * GROUNDING_USD_PER_SEARCH },
          }
        : null,
    };
    if (ctx.json) console.log(JSON.stringify(payload, null, 2));
    else {
      const cost =
        result.costUsd !== undefined
          ? ` (~$${result.costUsd.toFixed(3)}${groundingCostText(result.grounding)})`
          : "";
      console.log(`Wrote ${written.join(", ")} via ${result.provider}/${result.model}${cost}`);
      console.log(`  ${decision.reason}`);
      // Google's terms require the search suggestions be shown with the result.
      for (const s of result.grounding?.suggestions ?? []) {
        console.log(`  Google Search: ${s.query} — ${s.url}`);
      }
      if (renamed) console.log(`  renamed: ${renamed}`);
      if (result.note) console.log(`  model said: ${result.note}`);
      if (result.interactionId) {
        console.log(
          `  kept at Google as interaction ${result.interactionId}: continue it with --continue ${result.interactionId}`,
        );
      }
    }
    return 0;
  },
};

export default imageCommand;

import { lazySchema } from "../lazy-schema.js";
/**
 * `show_block` — the answer blocks, as one tool (D41).
 *
 * The kit draws a comparison table, stat tiles, a trend chart and ten more
 * blocks that belong INSIDE an answer, and until this contract nothing told
 * the model they existed. One tool with a discriminated union of blocks keeps
 * the system prompt to one paragraph and the contract count at five; the
 * per-block shape rules ride in the description, which the model reads once
 * per session rather than on every turn.
 *
 * The schemas mirror the kit's props field for field. The client's block
 * renderer is a switch typed by this payload that hands each variant to its
 * kit component, so a field the kit does not accept, or a kit prop the
 * schema does not carry, is a `tsc` error there. The tone unions below are
 * the kit's own sets; `packages/ui-react/tests/block-contract.test-d.ts`
 * asserts the equality in both directions, because the kit exports types and
 * the schema needs runtime lists, and the two can only drift silently.
 *
 * The tool has no side effect: the handler validates and echoes, so the
 * payload is the input, it needs no bridge, and both backends auto-allow it.
 * The root of the argument is an object, not the union itself, because the
 * Claude SDK's `tool()` takes a raw object shape; the union sits under
 * `block`.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// The kit's unions, as runtime lists
// ---------------------------------------------------------------------------

/** `Tone` in `@schlessera/brain-ui-kit`. */
export const BLOCK_TONES = ["amber", "gold", "teal", "purple", "blue", "red", "neutral"] as const;

/** `ValueTone`: any accent, or one of the two inks. */
export const BLOCK_VALUE_TONES = [...BLOCK_TONES, "ink", "dim"] as const;

/** `DeltaTone`: the trend pill has two readings and no third. */
export const BLOCK_DELTA_TONES = ["teal", "red"] as const;

/** `StepListVariant`. */
export const BLOCK_STEP_VARIANTS = ["numbered", "checklist", "progress"] as const;

/** `StepState`. */
export const BLOCK_STEP_STATES = ["done", "current", "todo"] as const;

/** `QuoteTone`: provenance, not severity, so no red. */
export const BLOCK_QUOTE_TONES = ["teal", "amber", "purple", "blue", "neutral"] as const;

/** `ContactKind`. */
export const BLOCK_CONTACT_KINDS = ["person", "company", "project"] as const;

/** `ContactTone`: the entity colours. */
export const BLOCK_CONTACT_TONES = ["teal", "blue", "purple", "amber", "neutral"] as const;

const tone = /* @__PURE__ */ lazySchema(() => z.enum(BLOCK_TONES));
const valueTone = /* @__PURE__ */ lazySchema(() => z.enum(BLOCK_VALUE_TONES));
const deltaTone = /* @__PURE__ */ lazySchema(() => z.enum(BLOCK_DELTA_TONES));

const toneDoc = "One of the kit's accents; omit for the default.";
const valueToneDoc =
  'One of the kit\'s accents, or "ink" (primary text) / "dim" (secondary text); omit for the default.';

/**
 * Icons are the kit's semantic keys (`IconName`), a list the SDK does not
 * carry because it lives next to React components. The client drops a key
 * the kit does not know rather than rendering an empty box.
 */
const iconDoc =
  'A kit icon key such as "wallet", "calendar", "deadline", "ledger", "health", "link", "file", "agent". Omit when unsure: an unknown key is dropped.';

/** The compact form's two shared descriptions (#6504); `tone` needs none. */
const compactValueToneDoc = '"ink" and "dim" are the text inks; the rest are accents.';
const compactIconDoc =
  'A kit icon key, e.g. "wallet", "calendar", "file"; an unknown one is dropped.';

// ---------------------------------------------------------------------------
// How the schema is written for the model (#336)
// ---------------------------------------------------------------------------

/**
 * Two ways to write the same accepted input in fewer characters, D47's two
 * reductions. Neither changes what a variant accepts: an id is metadata, not
 * a check, and a description is never one. #336 measured the Claude forms;
 * #563 verified the shared forms through Pi's openai-codex provider. The
 * shared and trimmed form now ships as `SHOW_BLOCK_INPUT_SCHEMA`. Historical
 * measurement arms retain explicit options so a changed default cannot
 * relabel their original flat baseline.
 */
export interface ShowBlockSchemaForm {
  /**
   * Reduction 1: `tone` and `valueTone`, each with its description, and
   * `icon` get a registry id, so the Agent SDK's draft-7 conversion emits
   * each once under `definitions` and references it at every site.
   */
  readonly sharedDefinitions: boolean;
  /**
   * Reduction 2: `false` drops the field descriptions that say what
   * `SHOW_BLOCK_DESCRIPTION` already says (the `restated` sites below).
   */
  readonly restatedProse: boolean;
  /**
   * Reduction 3 (#6504): every field description goes, and each kind's rules
   * ride on its variant instead, in one short paragraph; `tone`, `valueTone`
   * and `icon` are shared as optional definitions, so a site is a bare
   * `$ref`. Only a session that retained this form is listed it: an older
   * session keeps the bytes it was first sent.
   */
  readonly compact?: boolean;
}

/** The form that ships to a session created before #6504, and to every non-Claude caller. */
export const SHIPPED_SHOW_BLOCK_SCHEMA_FORM: ShowBlockSchemaForm = {
  sharedDefinitions: true,
  restatedProse: false,
};

/** The form a new Claude session retains (#6504). */
export const COMPACT_SHOW_BLOCK_SCHEMA_FORM: ShowBlockSchemaForm = {
  sharedDefinitions: true,
  restatedProse: false,
  compact: true,
};

/** What varies between forms; everything else is the same code in all of them. */
interface BlockFields {
  readonly tone: z.ZodOptional<typeof tone>;
  readonly valueTone: z.ZodOptional<typeof valueTone>;
  readonly icon: z.ZodOptional<z.ZodString>;
  /** A description that restates `SHOW_BLOCK_DESCRIPTION`, kept or dropped. */
  readonly restated: <T extends z.ZodType>(schema: T, doc: string) => T;
  /** A field description the compact form drops. */
  readonly doc: <T extends z.ZodType>(schema: T, doc: string) => T;
  /** A kind's rules, which only the compact form states on its variant. */
  readonly about: <T extends z.ZodType>(schema: T, doc: string) => T;
}

const kept = <T extends z.ZodType>(schema: T, doc: string): T => schema.describe(doc);
const dropped = <T extends z.ZodType>(schema: T): T => schema;

/**
 * The fields for one form. The registry ids are process-global
 * (`z.globalRegistry`), but they only collide when two DIFFERENT schemas with
 * the same id meet in one conversion, and `showBlockInputSchema` builds each
 * form once, so the ids below always name these objects.
 */
export function blockFields(form: ShowBlockSchemaForm): BlockFields {
  const restated = <T extends z.ZodType>(schema: T, doc: string): T =>
    form.restatedProse ? schema.describe(doc) : schema;
  if (form.compact) {
    return {
      tone: tone.optional().meta({ id: "tone" }),
      valueTone: valueTone.optional().describe(compactValueToneDoc).meta({ id: "valueTone" }),
      icon: z.string().optional().describe(compactIconDoc).meta({ id: "icon" }),
      restated: dropped,
      doc: dropped,
      about: kept,
    };
  }
  if (!form.sharedDefinitions) {
    return {
      tone: tone.optional().describe(toneDoc),
      valueTone: valueTone.optional().describe(valueToneDoc),
      icon: z.string().optional().describe(iconDoc),
      restated,
      doc: kept,
      about: dropped,
    };
  }
  return {
    tone: tone.describe(toneDoc).meta({ id: "tone" }).optional(),
    valueTone: valueTone.describe(valueToneDoc).meta({ id: "valueTone" }).optional(),
    icon: z.string().describe(iconDoc).meta({ id: "icon" }).optional(),
    restated,
    doc: kept,
    about: dropped,
  };
}

export const SHIPPED_FIELDS = /* @__PURE__ */ lazySchema(() =>
  blockFields(SHIPPED_SHOW_BLOCK_SCHEMA_FORM),
);

/**
 * Each kind's rules, as the compact form states them on its variant (#6504).
 * They say what `SHOW_BLOCK_DESCRIPTION`'s per-kind lines and the dropped
 * field descriptions said. That description is cut at the runtime's
 * 2048-character limit for an MCP tool description, so from `stats` on those
 * lines never reached the model; on the variant they do.
 */
export const KIND_RULES = {
  comparison:
    "2-4 options the reader is choosing between; three fit a phone. At most one column recommended, and then a footnote stating what it costs. cells: one per column, in order.",
  stats: "3-4 headline figures, each with a one-line meta.",
  trend:
    "One figure over time, values oldest first; ticks label the values. A delta only when there is a comparison; deltaTone teal is good, red bad.",
  table: "Records with 2-6 columns, one cell per column; right-align numbers.",
  bars: "Shares of a whole, pct 0-100. tone is the class of work, the same colour on every chart, not a judgement of the row.",
  receipt:
    "What a tool or a change did, as k/v rows; the footnote states its scope. A toned value fits one phone line at 25 characters (28 untoned).",
  steps:
    'numbered: a procedure; checklist: things to tick off; progress: work being done for the reader, with exactly one step "current".',
  timeline: "What happened when, oldest first; pulse only the one thing still happening.",
  schedule: "What is coming, grouped by day.",
  quote: "The exact words, when they are the evidence, with a source and a locator.",
  contact: "A person, company or project, when the answer is who.",
  files:
    "Local notes that support the answer, in reading order. path: exact and brain-relative, never a URL. reason: your claim, not evidence that the file was read; no retrieval scores.",
  map: "1-30 places in reading order; the surface numbers and draws them. lat/lon only when a source states them (name it in source); otherwise omit both, never estimate.",
  graph:
    "edges are pairs of node indices. Give labels, optional brain paths and at most one focus, never coordinates; only your edges are drawn. Your statement, not verified graph evidence.",
  track:
    "An imported GPX, KML or GeoJSON file: give only source.path from intake; never restate its coordinates.",
  link: "One page the reader may open: an absolute http(s) url with no user:password@. Your title and description are shown as yours; the page is never opened.",
  tracker:
    "Issues and pull requests you just changed, in the order you made them, instead of prose. qualifier: the close reason, label or review verdict. Never state repository, number or type: they come from the url.",
  suggestions:
    "At most two follow-ups the reader would plausibly ask next, grounded in this answer and phrased as they would type them; never generic. Omit it when the answer ends with a question. A tap fills the composer, never sends. Call it once, before the final sentence.",
} as const satisfies Record<BlockKind, string>;

// ---------------------------------------------------------------------------
// The thirteen answer blocks
// ---------------------------------------------------------------------------

export const comparisonBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("comparison"),
    columns: z
      .array(
        z.object({
          label: z.string().apply(f.doc, "The option's name."),
          note: z
            .string()
            .optional()
            .apply(f.doc, "A quiet mono line under the label: provenance, not a second value."),
          tone: f.valueTone,
          recommended: z
            .boolean()
            .optional()
            .apply(
              f.restated,
              "Tints the whole column. At most one column, and only with a footnote.",
            ),
        }),
      )
      .min(2)
      .max(4)
      .apply(
        f.restated,
        "The options being compared. Three fit a phone; four only on a wide screen.",
      ),
    rows: z
      .array(
        z.object({
          label: z.string().apply(f.doc, "The criterion."),
          cells: z
            .array(z.union([z.string(), z.object({ v: z.string(), tone: f.valueTone })]))
            .apply(
              f.doc,
              "One cell per column, in column order. A string, or {v, tone} to colour it.",
            ),
        }),
      )
      .min(1)
      .apply(f.doc, "The criteria, one row each."),
    corner: z.string().optional().apply(f.doc, "The top-left cell. Usually empty."),
    footnote: z
      .string()
      .optional()
      .apply(
        f.restated,
        "Why the recommendation is the recommendation, stated as a cost. Required when a column is recommended.",
      ),
  });

const COMPARISON_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => comparisonBlock(SHIPPED_FIELDS));

export const statsBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("stats"),
    tiles: z
      .array(
        z.object({
          label: z.string().apply(f.doc, "Short uppercase-able label."),
          value: z.string().apply(f.restated, "The figure, pre-formatted with its unit."),
          meta: z
            .string()
            .optional()
            .apply(f.doc, "A line under the value: the comparison or the period."),
          icon: f.icon,
          tone: f.valueTone,
        }),
      )
      .min(1)
      .max(8)
      .apply(
        f.restated,
        "Headline figures. Three or four read best; they wrap in threes on a phone.",
      ),
  });

const STATS_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => statsBlock(SHIPPED_FIELDS));

export const trendBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("trend"),
    label: z.string().optional().apply(f.doc, "The uppercase mono line above the number."),
    value: z
      .string()
      .optional()
      .apply(f.restated, "The headline figure, pre-formatted. The chart does no arithmetic."),
    delta: z
      .string()
      .optional()
      .apply(
        f.restated,
        'The change pill, e.g. "+12%" or "−3 days". Omit when there is no comparison.',
      ),
    deltaTone: deltaTone.optional().apply(f.doc, '"teal" for a good change, "red" for a bad one.'),
    values: z
      .array(z.number())
      .min(2)
      .apply(
        f.restated,
        "The series in its own unit, oldest first. Scaled against its own maximum.",
      ),
    ticks: z
      .array(z.string())
      .optional()
      .apply(
        f.doc,
        "One label per bucket; empty strings are unlabelled slots. Same length as values.",
      ),
    tone: f.tone,
  });

const TREND_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => trendBlock(SHIPPED_FIELDS));

export const tableBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("table"),
    columns: z
      .array(
        z.object({
          label: z.string(),
          align: z.enum(["left", "right"]).optional().apply(f.restated, "Right-align numbers."),
        }),
      )
      .min(1)
      .max(6),
    rows: z
      .array(
        z.object({
          cells: z
            .array(
              z.object({
                v: z.string(),
                tone: f.tone,
                mono: z.boolean().optional().apply(f.doc, "Monospace, for ids and figures."),
                bold: z.boolean().optional(),
              }),
            )
            .apply(f.doc, "One cell per column, in column order."),
        }),
      )
      .min(1)
      .apply(f.doc, "Records, one row each."),
  });

const TABLE_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => tableBlock(SHIPPED_FIELDS));

export const barsBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("bars"),
    rows: z
      .array(
        z.object({
          label: z.string(),
          pct: z.number().min(0).max(100).apply(f.restated, "The bar length, 0-100."),
          value: z.string().apply(f.restated, "The figure shown beside the bar, pre-formatted."),
          tone: tone
            .optional()
            .apply(
              f.restated,
              "The class of work this row is, not a judgement of it; the same class draws the same colour on every chart. Omit for the default.",
            ),
        }),
      )
      .min(1)
      .max(12)
      .apply(f.restated, "Shares of a whole, largest first unless the order means something."),
  });

const BARS_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => barsBlock(SHIPPED_FIELDS));

export const receiptBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("receipt"),
    title: z
      .string()
      .optional()
      .apply(f.doc, "The uppercase mono header. Omit for a bare row list."),
    titleIcon: f.icon,
    titleTone: f.tone,
    rows: z
      .array(
        z.object({
          k: z.string().apply(f.doc, "The key, short."),
          v: z.string().apply(f.restated, "The value, pre-formatted."),
          tone: f.valueTone,
        }),
      )
      .min(1),
    diff: z.string().optional().apply(f.doc, "A unified diff, rendered inset under the rows."),
    footnote: z.string().optional().apply(f.restated, "The scope line: what this receipt covers."),
  });

const RECEIPT_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => receiptBlock(SHIPPED_FIELDS));

export const stepsBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("steps"),
    steps: z
      .array(
        z.object({
          title: z.string(),
          detail: z.string().optional(),
          meta: z
            .string()
            .optional()
            .apply(f.doc, "A short right-aligned note: a duration, a place."),
          code: z
            .string()
            .optional()
            .apply(f.doc, "A mono line under the detail: a command, a bearing."),
          state: z
            .enum(BLOCK_STEP_STATES)
            .optional()
            .apply(f.restated, 'For "progress": exactly one "current".'),
        }),
      )
      .min(1),
    variant: z
      .enum(BLOCK_STEP_VARIANTS)
      .optional()
      .apply(
        f.restated,
        "numbered = a recipe to follow, checklist = things to tick off, progress = something being done for the reader.",
      ),
  });

const STEPS_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => stepsBlock(SHIPPED_FIELDS));

export const timelineBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("timeline"),
    items: z
      .array(
        z.object({
          time: z.string().apply(f.doc, 'Short, mono: "09:40", "Tue", "2019".'),
          title: z.string(),
          detail: z.string().optional(),
          meta: z.string().optional(),
          tone: f.tone,
          pulse: z
            .boolean()
            .optional()
            .apply(f.restated, "Reserved for the one event still happening."),
        }),
      )
      .min(1)
      .apply(f.restated, "What happened, in order."),
  });

const TIMELINE_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => timelineBlock(SHIPPED_FIELDS));

export const scheduleBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("schedule"),
    groups: z
      .array(
        z.object({
          day: z.string().apply(f.doc, '"Today", "Tomorrow", "Thu 24".'),
          meta: z.string().optional().apply(f.doc, "A note beside the day: a count, a place."),
          items: z
            .array(
              z.object({
                time: z.string(),
                title: z.string(),
                detail: z.string().optional(),
                tag: z.string().optional().apply(f.doc, 'A small pill. "conflict" is drawn gold.'),
                tone: f.tone,
              }),
            )
            .min(1),
        }),
      )
      .min(1)
      .apply(f.restated, "What is coming, grouped by day."),
  });

const SCHEDULE_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => scheduleBlock(SHIPPED_FIELDS));

export const quoteBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("quote"),
    quote: z.string().apply(f.restated, "The words themselves, verbatim."),
    source: z.string().optional().apply(f.doc, "Whose words: a document title, a person, a page."),
    locator: z.string().optional().apply(f.doc, "Line or section, so the reader can check it."),
    note: z.string().optional().apply(f.doc, "Why this is being surfaced."),
    tone: z
      .enum(BLOCK_QUOTE_TONES)
      .optional()
      .apply(f.doc, "Provenance colour; omit for the default."),
    icon: f.icon,
  });

const QUOTE_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => quoteBlock(SHIPPED_FIELDS));

export const contactBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("contact"),
    label: z.string().apply(f.doc, "The display name."),
    role: z.string().optional().apply(f.doc, "What they are to the reader, or their title."),
    contactKind: z
      .enum(BLOCK_CONTACT_KINDS)
      .optional()
      .apply(f.doc, "Decides the avatar shape and the default colour."),
    badge: z.string().optional().apply(f.doc, "A soft chip beside the name: standing, not status."),
    tone: z
      .enum(BLOCK_CONTACT_TONES)
      .optional()
      .apply(f.doc, "The entity colour; omit for the kind's default."),
    facts: z
      .array(
        z.object({
          k: z.string(),
          v: z.string(),
          tone: f.valueTone,
        }),
      )
      .optional()
      .apply(f.doc, "Key-value facts: last contact, company, city."),
    initials: z.string().optional().apply(f.doc, "Derived from the label when absent."),
  });

const CONTACT_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => contactBlock(SHIPPED_FIELDS));

/**
 * A page the reader may want to open (#43). The schema bounds the shape; what
 * the address may BE is `classifyLink`'s call (`@schlessera/brain-render-template/links`),
 * made by the handler, which rejects a refused address, and again by the
 * card, which draws a refused one as withheld. The host is deliberately not a
 * field: it is derived from `url`, so the model cannot state one that
 * disagrees with where the link goes. Nothing is fetched to render it.
 */
export const linkBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("link"),
    url: z
      .string()
      .min(1)
      .max(2048)
      .apply(
        f.doc,
        "The absolute http(s) address, exactly as the reader should open it. No user:password@. Brain does not open or check it.",
      ),
    title: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .apply(f.doc, "What the page is, in your words. Plain text; shown as written by you."),
    description: z
      .string()
      .max(240)
      .optional()
      .apply(
        f.doc,
        "One or two sentences on why it is relevant. Plain text; shown as written by you.",
      ),
  });

const LINK_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => linkBlock(SHIPPED_FIELDS));

/** What happened to a tracker item: the kit's `TrackerAction`. */
export const BLOCK_TRACKER_ACTIONS = [
  "opened",
  "closed",
  "reopened",
  "merged",
  "labeled",
  "commented",
  "reviewed",
] as const;

/** The most events one `tracker` block carries. */
const TRACKER_EVENTS_MAX = 20;

/**
 * Changes the model made to an issue tracker, one line each (#1001). Every
 * event is the model's report of its own act; nothing is fetched to check it.
 *
 * The item's identity is deliberately not a field (D1 on #1001): repository,
 * number and type are derived from a GitHub-shaped `url` by the kit, and a
 * non-GitHub address shows only its title, action and host. An event that
 * carries any key besides its four is rejected with the key named, so a
 * `repository` or `number` the model supplies cannot reach a pill that would
 * contradict where the pill goes. Each `url` passes the link policy as a
 * `link` block's does: the handler rejects a refused one, and the kit draws
 * one that reaches it anyway as withheld.
 */
const trackerEvent = (f: BlockFields) =>
  z
    .object({
      url: z
        .string()
        .min(1)
        .max(2048)
        .apply(
          f.doc,
          "The item's absolute https address, e.g. https://github.com/<owner>/<name>/issues/<n> or .../pull/<n>. Repository, number and type are read from it; never state them.",
        ),
      action: z.enum(BLOCK_TRACKER_ACTIONS).apply(f.doc, "What you did to the item."),
      qualifier: z
        .string()
        .trim()
        .min(1)
        .max(60)
        .regex(/^[^\r\n]*$/, "one line")
        .optional()
        .apply(
          f.doc,
          'A short note on the action: the close reason ("completed", "not planned", "duplicate"), the label name, or the review verdict ("approved", "changes requested"). Omit otherwise.',
        ),
      title: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .regex(/^[^\r\n]*$/, "one line")
        .apply(
          f.doc,
          "The item's title, one line. Shown as written by you, truncated to the line.",
        ),
    })
    .strict();

export const trackerBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("tracker"),
    events: z
      .array(trackerEvent(f))
      .min(1)
      .max(TRACKER_EVENTS_MAX)
      .apply(f.doc, "The changes in the order you made them. 1-20."),
  });

const TRACKER_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => trackerBlock(SHIPPED_FIELDS));

/**
 * Several named places, drawn on real geography with a numbered list under
 * them (#44). The model says WHICH places; the surface decides HOW they are
 * drawn. That is why nothing that shapes the drawing is here: no span, zoom,
 * bbox, height, paths, tone or numbering. Those are the levers that would let
 * a map claim more than it knows. A coordinate is the brain's claim, never
 * something the background geography verifies, and a place with no position
 * is listed without one rather than given an estimated pin.
 *
 * The cap is a schema rejection the model sees and must fix. Nothing is ever
 * cut on the client: every place is a row in the list, numbered in payload
 * order, whatever the map could fit.
 */
const mapPlace = (f: BlockFields) =>
  z
    .object({
      label: z.string().min(1).max(80).apply(f.doc, "The place's name. Wraps; never cut."),
      lat: z.number().min(-90).max(90).optional(),
      lon: z.number().min(-180).max(180).optional(),
      meta: z.string().max(40).optional().apply(f.doc, "A short fact: a time, a day, a count."),
      source: z
        .string()
        .max(80)
        .optional()
        .apply(f.doc, "Where you got the position: a note path, a document."),
      accuracyM: z
        .number()
        .positive()
        .max(100_000)
        .optional()
        .apply(
          f.doc,
          "How sure the position is, in metres, if a source says so. Omit rather than guess.",
        ),
    })
    .refine((place) => (place.lat === undefined) === (place.lon === undefined), {
      message: "lat and lon come together",
    });

export const MAP_PLACE_SCHEMA = /* @__PURE__ */ lazySchema(() => mapPlace(SHIPPED_FIELDS));

export const mapBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("map"),
    title: z
      .string()
      .max(60)
      .optional()
      .apply(f.doc, "What the set is: 'Where the crew went ashore'."),
    places: z
      .array(mapPlace(f))
      .min(1)
      .max(30)
      .apply(
        f.restated,
        "In the order the reader should read them; the numbers follow this order. A place with no known position goes in WITHOUT lat/lon; never estimate one.",
      ),
  });

const MAP_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => mapBlock(SHIPPED_FIELDS));

export type MapPlace = z.infer<typeof MAP_PLACE_SCHEMA>;

/** Imported file evidence: the surface resolves the original, rather than model-restated coordinates. */
export const trackBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("track"),
    source: z.object({
      path: z
        .string()
        .min(1)
        .max(512)
        .apply(
          f.doc,
          "The staged track file path returned by attachment intake. The surface reads this file; do not restate its coordinates.",
        ),
    }),
    title: z
      .string()
      .max(100)
      .optional()
      .apply(f.doc, "A short title. Source provenance and measurements come from the file."),
  });

const TRACK_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => trackBlock(SHIPPED_FIELDS));

// ---------------------------------------------------------------------------
// The one block that is not part of the answer
// ---------------------------------------------------------------------------

/** The longest follow-up a chip holds: two lines at 320px, never ellipsised. */
const SUGGESTION_MAX_LENGTH = 80;

/** The shortest one worth offering. */
const SUGGESTION_MIN_LENGTH = 4;

/** At most two: past that it is a menu of the model's ideas. */
const SUGGESTIONS_MAX_ITEMS = 2;

/**
 * Follow-ups the model offers after its own answer (#40). The data projection
 * of the kit's `SuggestionChips` minus `onClick` (a callback) and `tone` (a
 * suggestion never carries an effect, so it is never amber), asserted in both
 * directions by `packages/ui-react/tests/block-contract.test-d.ts`.
 *
 * Unlike every other kind it is not drawn where it is called: the client
 * lifts the turn's last valid call to the answer's closing row (D50), and a
 * chip fills the composer; it never sends.
 */
export const suggestionsBlock = (f: BlockFields, rejectUnknown = false) => {
  const item = z.object({
    label: z
      .string()
      .trim()
      .min(SUGGESTION_MIN_LENGTH)
      .max(SUGGESTION_MAX_LENGTH)
      .regex(/^[^\r\n]*$/, "one line")
      .apply(f.doc, "The follow-up as the reader would type it; one line, at most 80 characters."),
    icon: f.icon,
  });
  const block = z.object({
    kind: z.literal("suggestions"),
    label: z
      .string()
      .trim()
      .min(1)
      .max(24)
      .optional()
      .apply(f.doc, 'The uppercase mono line above the chips. Omit for the default, "Ask next".'),
    items: z
      .array(rejectUnknown ? item.strict() : item)
      .min(1)
      .max(SUGGESTIONS_MAX_ITEMS)
      .apply(f.restated, "One or two follow-ups grounded in this answer."),
  });
  return rejectUnknown ? block.strict() : block;
};

const SUGGESTIONS_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => suggestionsBlock(SHIPPED_FIELDS));

/** Supporting local notes, with agent-authored plain-text reasons. */
export const filesBlock = (f: BlockFields) =>
  z.object({
    kind: z.literal("files"),
    items: z
      .array(
        z.object({
          path: z
            .string()
            .min(1)
            .max(1024)
            .apply(f.doc, "The exact brain-relative file path; never an external URL."),
          reason: z
            .string()
            .max(240)
            .optional()
            .apply(
              f.doc,
              "Why this note supports the answer, as your own claim; plain text, not a retrieval score.",
            ),
        }),
      )
      .min(1)
      .max(20)
      .apply(f.doc, "One to twenty supporting notes in the order the reader should inspect them."),
  });

const FILES_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => filesBlock(SHIPPED_FIELDS));

/** The agent supplies topology, never coordinates or inferred relationships. */
export const graphBlock = (f: BlockFields) =>
  z
    .object({
      kind: z.literal("graph"),
      title: z.string().max(60).optional(),
      nodes: z
        .array(
          z.object({
            label: z.string().min(1).max(80),
            path: z
              .string()
              .max(1024)
              .optional()
              .apply(
                f.doc,
                "Optional brain-relative file link; refused destinations are plain text.",
              ),
            tone: f.tone,
            focus: z.boolean().optional(),
          }),
        )
        .min(2)
        .max(20)
        .transform((nodes) => {
          let focused = false;
          return nodes.map((node) => {
            if (!node.focus) return node;
            const first = !focused;
            focused = true;
            return { ...node, focus: first };
          });
        }),
      edges: z
        .array(z.tuple([z.number().int().min(0), z.number().int().min(0)]))
        .max(40)
        .transform((edges) => {
          const seen = new Set<string>();
          return edges.filter(([a, b]) => {
            const key = a < b ? `${a}:${b}` : `${b}:${a}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        }),
      legend: z
        .array(z.object({ label: z.string().min(1).max(40), tone: f.tone }))
        .max(7)
        .optional(),
      meta: z.string().max(40).optional(),
    })
    .superRefine((block, ctx) => {
      block.edges.forEach(([a, b], i) => {
        if (a === b || a >= block.nodes.length || b >= block.nodes.length)
          ctx.addIssue({
            code: "custom",
            path: ["edges", i],
            message: "Edges must join two different supplied nodes by their indices.",
          });
      });
    });
const GRAPH_BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() => graphBlock(SHIPPED_FIELDS));

export const OTHER_BLOCK_SCHEMAS = [
  COMPARISON_BLOCK_SCHEMA,
  STATS_BLOCK_SCHEMA,
  TREND_BLOCK_SCHEMA,
  TABLE_BLOCK_SCHEMA,
  BARS_BLOCK_SCHEMA,
  RECEIPT_BLOCK_SCHEMA,
  STEPS_BLOCK_SCHEMA,
  TIMELINE_BLOCK_SCHEMA,
  SCHEDULE_BLOCK_SCHEMA,
  QUOTE_BLOCK_SCHEMA,
  CONTACT_BLOCK_SCHEMA,
  FILES_BLOCK_SCHEMA,
  MAP_BLOCK_SCHEMA,
  GRAPH_BLOCK_SCHEMA,
  TRACK_BLOCK_SCHEMA,
  LINK_BLOCK_SCHEMA,
  TRACKER_BLOCK_SCHEMA,
] as const;

/** Rendered block data: discard unknown fields, including on stored suggestions. */
export const BLOCK_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.discriminatedUnion("kind", [...OTHER_BLOCK_SCHEMAS, SUGGESTIONS_BLOCK_SCHEMA]),
);

export type Block = z.infer<typeof BLOCK_SCHEMA>;
export type BlockKind = Block["kind"];

/** Every block kind, in the order the brief names them. */
export const BLOCK_KINDS: readonly BlockKind[] = [
  "comparison",
  "stats",
  "trend",
  "table",
  "bars",
  "receipt",
  "steps",
  "timeline",
  "schedule",
  "quote",
  "contact",
  "files",
  "map",
  "graph",
  "track",
  "link",
  "tracker",
  "suggestions",
] as const;

/**
 * Render echoed arguments by discarding unknown fields. Keep this separate
 * from new-call validation: suggestions reject extras on new calls (#635),
 * while otherwise valid stored/replayed suggestions still render. Other
 * block kinds retain their existing parsing behavior in both paths.
 */
export const SHOW_BLOCK_PAYLOAD_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.object({ block: BLOCK_SCHEMA }),
);

export type ShowBlockPayload = z.infer<typeof SHOW_BLOCK_PAYLOAD_SCHEMA>;

import { z } from "zod";
import { lazySchema } from "../lazy-schema.js";
import { defineToolComponentContract } from "./contract.js";
import {
  SHIPPED_FIELDS,
  SHIPPED_SHOW_BLOCK_SCHEMA_FORM,
  OTHER_BLOCK_SCHEMAS,
  SHOW_BLOCK_PAYLOAD_SCHEMA,
  FILES_BLOCK_SCHEMA,
  TRACK_BLOCK_SCHEMA,
  LINK_BLOCK_SCHEMA,
  TRACKER_BLOCK_SCHEMA,
  blockFields,
  comparisonBlock,
  statsBlock,
  trendBlock,
  tableBlock,
  barsBlock,
  receiptBlock,
  stepsBlock,
  timelineBlock,
  scheduleBlock,
  quoteBlock,
  contactBlock,
  mapBlock,
  graphBlock,
  suggestionsBlock,
  type ShowBlockSchemaForm,
} from "./block-schemas.js";
export {
  BLOCK_TONES,
  BLOCK_VALUE_TONES,
  BLOCK_DELTA_TONES,
  BLOCK_STEP_VARIANTS,
  BLOCK_STEP_STATES,
  BLOCK_QUOTE_TONES,
  BLOCK_CONTACT_KINDS,
  BLOCK_CONTACT_TONES,
  BLOCK_TRACKER_ACTIONS,
  SHIPPED_SHOW_BLOCK_SCHEMA_FORM,
  BLOCK_SCHEMA,
  BLOCK_KINDS,
  type MapPlace,
  type ShowBlockSchemaForm,
  type Block,
} from "./block-schemas.js";

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

import { SHOW_BLOCK_TOOL_NAME } from "./bridge-names.js";

export const SHOW_BLOCK_DESCRIPTION = /* @__PURE__ */ (() =>
  [
    "Render one structured block inline in your answer, at the point where you call it: a comparison table, stat tiles, a trend chart, a data table, a bar list, a receipt, a step list, a timeline, a schedule, a quote card, a contact card, a supporting-files list, a map of places, a small graph, an imported track, a link card or a list of tracker changes. One kind is the exception: suggestions is not drawn where you call it but under the finished answer.",
    "files: local notes that support the answer, with optional plain-text reasons. Use exact brain-relative paths; reasons are your claims, not evidence that a file was read. Do not invent retrieval scores. Invalid or unavailable paths never authorize another destination.",
    "graph: 2-20 nodes, at most 40 indexed edges. Supply labels, optional brain paths and one focus, never coordinates; only supplied relationships are drawn, duplicates are removed. This is your statement, not host-verified graph evidence.",
    "If you are about to write a markdown table, stop and call this instead: kind=comparison when the columns are options the reader is choosing between, kind=table otherwise. A markdown table in this chat is a block that was not drawn.",
    "The block IS part of the answer, so call it where the block belongs and write the prose around it; do not repeat the block's contents in prose, and do not draw the same thing as a markdown table. One or two blocks per answer; more than three is a dashboard, not an answer.",
    "Values are strings you have already formatted with their unit and precision; the blocks do no arithmetic, no rounding and no currency. Keep labels short: they are read on a phone.",
    "comparison: the reader is choosing between 2-4 options. Three columns fit a phone; use four only when the reader is on a wide screen. Mark at most one column recommended, and then give a footnote that states what the recommendation costs.",
    "stats: 3-4 headline figures with a one-line meta each; they wrap in threes. trend: one figure over time, values oldest first, a delta pill only when there is a comparison. table: records with 2-6 columns, right-align numbers. bars: shares of a whole, pct 0-100; tone is the class of work (the same class draws the same colour on every chart), not a judgement of the row.",
    "receipt: what a tool or a change did, as key/value rows, with a footnote for scope; a toned value fits one phone line at 25 characters (28 untoned) and wraps past it. steps: a procedure (numbered), things to tick off (checklist) or work being done for the reader (progress, exactly one current step).",
    "timeline: what happened when, oldest first, pulse only on the one thing still happening. schedule: what is coming, grouped by day. quote: the exact words with a source and a locator, when the words themselves are the evidence. contact: a person, company or project with facts, when the answer is who.",
    "map: 1-30 named places in reading order; the surface numbers them, draws them on real geography and lists every one under the map. Give lat/lon only when a source states them and name the source; list a place without them rather than estimating. You choose the places, never the zoom or the drawing.",
    "track: a validated GPX, KML or supported GeoJSON attachment. Give only source.path from intake; the surface reads the original, calculates shared measurements and draws it without inferring recorded travel. Never restate coordinates or choose a viewport.",
    "link: one external page the reader may want to open, with an absolute http(s) url and no user:password@. Brain shows its address and marks your title and description as yours; it never opens the page. A url that is relative, not http(s), carries credentials, or mixes alphabets in one part of its name is rejected with the reason.",
    "tracker: issues and pull requests you just opened, closed, reopened, merged, labeled, commented on or reviewed, 1-20 events in the order you made them, each with the item's url, the action and its title. Use it instead of listing tracker changes in prose: each event is drawn as one tappable line that opens the item. Give closed its reason, labeled its label and reviewed its verdict as the qualifier. Never state the repository, number or type: they are read from a github.com url, and a field naming them is rejected. A url the link policy refuses is rejected with the reason, as for link.",
    "suggestions: at most two follow-ups the reader would plausibly ask next, each grounded in this answer and phrased as the reader would type it; omit it when the answer ends by asking the reader something, and never add generic ones. Tapping one only puts it in the reader's composer to edit; it never sends. Call it at most once, before the answer's final sentence; it is drawn under the finished answer wherever you call it.",
    "The tool has no side effect and returns what it was given; a rejected call means the block did not fit its schema, or a link's or tracker event's address was refused, so fix the shape or the address rather than retrying it unchanged.",
  ].join("\n"))();

export const SHOW_BLOCK_INPUT_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.object({
    block: z.discriminatedUnion("kind", [
      ...OTHER_BLOCK_SCHEMAS,
      suggestionsBlock(SHIPPED_FIELDS, true),
    ]),
  }),
);

export type ShowBlockInput = z.infer<typeof SHOW_BLOCK_INPUT_SCHEMA>;

const FORMS = /* @__PURE__ */ new Map<string, typeof SHOW_BLOCK_INPUT_SCHEMA>();

/**
 * `show_block`'s input schema written in `form` (#336). The shipped form is
 * `SHOW_BLOCK_INPUT_SCHEMA` itself. Any other form is built once per process,
 * so its registry ids are registered once, and it accepts exactly the input
 * the shipped form accepts; `tests/show-block-schema-forms.test.ts` holds it
 * to that.
 */
export function showBlockInputSchema(form: ShowBlockSchemaForm): typeof SHOW_BLOCK_INPUT_SCHEMA {
  if (
    form.sharedDefinitions === SHIPPED_SHOW_BLOCK_SCHEMA_FORM.sharedDefinitions &&
    form.restatedProse === SHIPPED_SHOW_BLOCK_SCHEMA_FORM.restatedProse
  ) {
    return SHOW_BLOCK_INPUT_SCHEMA;
  }
  const key = `${form.sharedDefinitions}/${form.restatedProse}`;
  let schema = FORMS.get(key);
  if (!schema) {
    const f = blockFields(form);
    schema = z.object({
      block: z.discriminatedUnion("kind", [
        comparisonBlock(f),
        statsBlock(f),
        trendBlock(f),
        tableBlock(f),
        barsBlock(f),
        receiptBlock(f),
        stepsBlock(f),
        timelineBlock(f),
        scheduleBlock(f),
        quoteBlock(f),
        contactBlock(f),
        FILES_BLOCK_SCHEMA,
        mapBlock(f),
        graphBlock(f),
        TRACK_BLOCK_SCHEMA,
        // No tone, icon or restated field, so every form shares the one schema.
        LINK_BLOCK_SCHEMA,
        // The same: an event has no tone, icon or restated field either.
        TRACKER_BLOCK_SCHEMA,
        suggestionsBlock(f, true),
      ]),
    });
    FORMS.set(key, schema);
  }
  return schema;
}

export const SHOW_BLOCK_CONTRACT = /* @__PURE__ */ defineToolComponentContract({
  name: SHOW_BLOCK_TOOL_NAME,
  description: SHOW_BLOCK_DESCRIPTION,
  input: SHOW_BLOCK_INPUT_SCHEMA,
  payload: SHOW_BLOCK_PAYLOAD_SCHEMA,
  brief: (name) =>
    `- **Never write a markdown table; call \`${name}\` instead.** It renders
  one inline block: tables are \`comparison\` (options) or \`table\`
  (records). When a shape beats prose: \`stats\` for 3–4 headline figures; a \`trend\` for one figure over time; \`bars\`
  for shares of a whole; a \`receipt\` for what a tool or a change did;
  \`steps\` for a procedure; a \`timeline\` for what happened when; a
  \`schedule\` for what is coming; a \`quote\` as
  evidence; a \`contact\` when the answer is who; \`files\` for local notes; a \`map\` for several
  places; a \`graph\` for connections; a \`track\` for an imported file; a \`link\` for a page to open. Write the prose around the block,
  never its contents again.`,
});

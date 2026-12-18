/**
 * #6504: the compact `ask_user_form` and `ask_user_list` schemas a new Claude
 * session lists accept exactly what the original ones accept, and say the
 * same thing about every field but its prose. The original ones stay what
 * every older session was first sent; `first-request-surface.test.ts` pins
 * their bytes.
 */
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  ASK_USER_FORM_DESCRIPTION,
  ASK_USER_FORM_INPUT_SCHEMA,
  COMPACT_ASK_USER_FORM_DESCRIPTION,
  COMPACT_ASK_USER_FORM_INPUT_SCHEMA,
} from "../src/tool-contracts/form.js";
import {
  ASK_USER_LIST_DESCRIPTION,
  ASK_USER_LIST_INPUT_SCHEMA,
  COMPACT_ASK_USER_LIST_DESCRIPTION,
  COMPACT_ASK_USER_LIST_INPUT_SCHEMA,
} from "../src/tool-contracts/bridge.js";
import { ASK_DEFERRAL_DESCRIPTION } from "../src/tool-contracts/ask-deferral.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** The draft-7 input schema, as the Claude Agent SDK lists it. */
const listed = (schema: z.ZodType) =>
  z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as JsonObject;

/** `schema` with every local reference replaced by its definition and every description removed. */
function constraints(schema: JsonObject): Json {
  const definitions = (schema.definitions ?? {}) as JsonObject;
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== "object") return node;
    if (Object.keys(node).length === 1 && typeof node.$ref === "string")
      return walk(definitions[node.$ref.slice("#/definitions/".length)]!);
    return Object.fromEntries(
      Object.entries(node)
        .filter(
          ([key, value]) =>
            key !== "definitions" && !(key === "description" && typeof value === "string"),
        )
        .map(([key, value]) => [key, walk(value)]),
    );
  };
  return walk(schema);
}

function verdict(schema: z.ZodType, input: unknown) {
  const parsed = schema.safeParse(input);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path })),
      };
}

const option = (label: string) => ({ label });
const item = (id: string) => ({ id, label: `Ithaca ${id}` });
const items = (count: number) => Array.from({ length: count }, (_, i) => item(`i${i}`));

const FORM_ACCEPTED: Record<string, unknown> = {
  "every node kind, with a condition and every optional field": {
    prompt: "Plan the voyage home",
    nodes: [
      {
        id: "route",
        kind: "single",
        prompt: "Which route?",
        header: "Route",
        required: false,
        options: [
          { label: "Coast", description: "Slower, safer", preview: "Past the Sirens" },
          option("Open sea"),
        ],
      },
      {
        id: "crew",
        kind: "multi",
        prompt: "Who rows?",
        showIf: { node: "route", anyOf: ["Coast"] },
        options: [option("Eurylochus"), option("Elpenor")],
      },
      {
        id: "stores",
        kind: "scale",
        prompt: "How much of each?",
        scale: [option("None"), option("Some"), option("Plenty")],
        items: [{ id: "wine", label: "Wine", detail: "From Maron", link: "https://example.org" }],
        notes: true,
      },
      { id: "order", kind: "rank", prompt: "Which harbour first?", items: items(3), cutoff: 2 },
      { id: "note", kind: "text", prompt: "Anything else?" },
    ],
  },
  "the upper bounds": {
    prompt: "p".repeat(300),
    nodes: [
      {
        id: "s",
        kind: "scale",
        prompt: "Rate",
        scale: Array.from({ length: 8 }, (_, i) => option(`o${i}`)),
        items: items(30),
      },
      { id: "r", kind: "rank", prompt: "Rank", items: items(15), cutoff: 15 },
    ],
  },
};

const FORM_REFUSED: Record<string, unknown> = {
  "no nodes": { prompt: "Plan", nodes: [] },
  "an unknown node kind": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "slider", prompt: "How far?" }],
  },
  "a choice with one option": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "single", prompt: "Route?", options: [option("Coast")] }],
  },
  "a header over twelve characters": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "text", prompt: "Note", header: "h".repeat(13) }],
  },
  "a condition matching nothing": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "text", prompt: "Note", showIf: { node: "b", anyOf: [] } }],
  },
  "an option label over forty characters": {
    prompt: "Plan",
    nodes: [
      { id: "a", kind: "multi", prompt: "Who?", options: [option("o".repeat(41)), option("b")] },
    ],
  },
  "nine scale options": {
    prompt: "Plan",
    nodes: [
      {
        id: "a",
        kind: "scale",
        prompt: "Rate",
        scale: Array.from({ length: 9 }, (_, i) => option(`o${i}`)),
        items: items(1),
      },
    ],
  },
  "thirty-one scale items": {
    prompt: "Plan",
    nodes: [
      {
        id: "a",
        kind: "scale",
        prompt: "Rate",
        scale: [option("a"), option("b")],
        items: items(31),
      },
    ],
  },
  "a rank of one item": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "rank", prompt: "Rank", items: items(1) }],
  },
  "a fractional cutoff": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "rank", prompt: "Rank", items: items(3), cutoff: 1.5 }],
  },
  "an item without a label": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "rank", prompt: "Rank", items: [{ id: "x" }, item("y")] }],
  },
  "a required flag that is not a boolean": {
    prompt: "Plan",
    nodes: [{ id: "a", kind: "text", prompt: "Note", required: "no" }],
  },
};

const LIST_ACCEPTED: Record<string, unknown> = {
  "every optional field": {
    prompt: "How did these land?",
    scale: [{ label: "loved", description: "Would sail again" }, option("fine")],
    items: [
      { id: "aeaea", label: "Aeaea", detail: "A year with Circe", link: "https://example.org" },
    ],
    allowSkip: false,
    notes: true,
  },
  "the upper bounds": {
    prompt: "p".repeat(300),
    scale: Array.from({ length: 8 }, (_, i) => option(`o${i}`)),
    items: items(30),
  },
};

const LIST_REFUSED: Record<string, unknown> = {
  "one scale option": { prompt: "Rate", scale: [option("a")], items: items(1) },
  "nine scale options": {
    prompt: "Rate",
    scale: Array.from({ length: 9 }, (_, i) => option(`o${i}`)),
    items: items(1),
  },
  "no items": { prompt: "Rate", scale: [option("a"), option("b")], items: [] },
  "thirty-one items": { prompt: "Rate", scale: [option("a"), option("b")], items: items(31) },
  "an empty prompt": { prompt: "", scale: [option("a"), option("b")], items: items(1) },
  "an item id over sixty-four characters": {
    prompt: "Rate",
    scale: [option("a"), option("b")],
    items: [item("i".repeat(65))],
  },
  "a notes flag that is not a boolean": {
    prompt: "Rate",
    scale: [option("a"), option("b")],
    items: items(1),
    notes: "yes",
  },
};

const TOOLS = [
  {
    name: "ask_user_form",
    original: ASK_USER_FORM_INPUT_SCHEMA,
    compact: COMPACT_ASK_USER_FORM_INPUT_SCHEMA,
    originalDescription: ASK_USER_FORM_DESCRIPTION,
    compactDescription: COMPACT_ASK_USER_FORM_DESCRIPTION,
    accepted: FORM_ACCEPTED,
    refused: FORM_REFUSED,
  },
  {
    name: "ask_user_list",
    original: ASK_USER_LIST_INPUT_SCHEMA,
    compact: COMPACT_ASK_USER_LIST_INPUT_SCHEMA,
    originalDescription: ASK_USER_LIST_DESCRIPTION,
    compactDescription: COMPACT_ASK_USER_LIST_DESCRIPTION,
    accepted: LIST_ACCEPTED,
    refused: LIST_REFUSED,
  },
];

for (const tool of TOOLS) {
  describe(`compact ${tool.name}`, () => {
    test("parses every accepted and refused input as the original does", () => {
      for (const [name, input] of Object.entries(tool.accepted)) {
        const result = verdict(tool.compact, input);
        expect(result.ok, `ACCEPTED ${name}`).toBe(true);
        expect(result, name).toEqual(verdict(tool.original, input));
      }
      for (const [name, input] of Object.entries(tool.refused)) {
        const original = verdict(tool.original, input);
        expect(original.ok, `ORIGINAL_REFUSES ${name}`).toBe(false);
        expect(verdict(tool.compact, input), name).toEqual(original);
      }
    });

    test("lists every constraint of the original, in fewer bytes", () => {
      const original = listed(tool.original);
      const compact = listed(tool.compact);
      expect(constraints(compact)).toEqual(constraints(original));
      expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(original).length);
      // No field prose: the compact description states it.
      expect(JSON.stringify(compact)).not.toContain('"description":"');
    });

    test("its description is whole under the runtime's cap, keeps the deferral text, and the tool is smaller", () => {
      expect(tool.compactDescription.length).toBeLessThanOrEqual(2048);
      expect(tool.compactDescription.endsWith(`\n${ASK_DEFERRAL_DESCRIPTION}`)).toBe(true);
      // The form's description grows by the two rules its schema drops; the tool still shrinks.
      const bytes = (description: string, schema: z.ZodType) =>
        JSON.stringify({ description, input_schema: listed(schema) }).length;
      expect(bytes(tool.compactDescription, tool.compact)).toBeLessThan(
        bytes(tool.originalDescription, tool.original),
      );
    });
  });
}

test("the compact form lists showIf, an option and an item once each", () => {
  const compact = listed(COMPACT_ASK_USER_FORM_INPUT_SCHEMA);
  expect(Object.keys(compact.definitions as JsonObject).sort()).toEqual([
    "item",
    "option",
    "showIf",
  ]);
  const text = JSON.stringify(compact);
  expect(text.split('{"$ref":"#/definitions/showIf"}').length - 1).toBe(5);
  expect(text.split('{"$ref":"#/definitions/option"}').length - 1).toBe(3);
  expect(text.split('{"$ref":"#/definitions/item"}').length - 1).toBe(2);
});

test("the compact form description states the two rules its schema no longer carries", () => {
  expect(COMPACT_ASK_USER_FORM_DESCRIPTION).toContain("Other never reveals a branch");
  expect(COMPACT_ASK_USER_FORM_DESCRIPTION).toContain(
    "required defaults to true, and only visible required nodes must be completed",
  );
});

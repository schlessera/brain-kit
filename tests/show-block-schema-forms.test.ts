/**
 * `show_block`'s schema forms, asserted (#336, D47).
 *
 * The forms exist so that the A/B in `measure-show-block.ts --schema-forms`
 * measures exactly what would ship. That is only worth something if three
 * things hold, and each is asserted here rather than argued:
 *
 * - **What ships matches the measured choice.** The shipped form lists shared
 *   definitions, and the trimmed arm lists what the production factory lists.
 * - **Every form accepts exactly what the shipped form accepts.** The kit's
 *   own fixtures, one per kind, and a set of payloads each form must refuse,
 *   parse identically through all of them: the same verdict, the same output,
 *   the same issues. This is the proof the issue's "Contract impact" asks for.
 * - **Each form says what it claims to.** `shared` puts `tone`, `valueTone`
 *   and `icon` under `definitions` and dereferences back to the flat schema;
 *   `shared-trimmed` drops only the restated descriptions.
 *
 * Keyless: the schemas are listed over the Agent SDK's own in-process MCP
 * server, the serialisation the CLI forwards, and nothing is sent anywhere.
 */

import { describe, expect, test } from "bun:test";

import {
  BLOCK_KINDS,
  COMPACT_SHOW_BLOCK_DESCRIPTION,
  COMPACT_SHOW_BLOCK_INPUT_SCHEMA,
  COMPACT_SHOW_BLOCK_SCHEMA_FORM,
  SHIPPED_SHOW_BLOCK_SCHEMA_FORM,
  SHOW_BLOCK_INPUT_SCHEMA,
  showBlockInputSchema,
} from "../packages/ui-sdk/src/tool-contracts/blocks.ts";
import { KIND_RULES } from "../packages/ui-sdk/src/tool-contracts/block-schemas.ts";
import { BLOCKS, SUGGESTIONS } from "../packages/ui-react/tests/block-fixtures.ts";
import {
  dereference,
  descriptions,
  type Json,
  type JsonObject,
} from "../scripts/measure/attribute-show-block-schema.ts";
import {
  listedShowBlock,
  listedTool,
  SCHEMA_ARM_NAMES,
  SCHEMA_ARMS,
} from "../scripts/measure/show-block-schema-forms.ts";

const FIXTURES: unknown[] = [...Object.values(BLOCKS), SUGGESTIONS];

/**
 * Payloads every form must refuse. Each one breaks a field the forms write
 * differently, or a rule next to one, so a form that loosened a shared field
 * would accept it.
 */
const REFUSED: Record<string, unknown> = {
  "a valueTone outside the set": {
    kind: "stats",
    tiles: [{ label: "Crew", value: "600", tone: "crimson" }],
  },
  "an ink tone where only an accent is allowed": { kind: "trend", values: [1, 2], tone: "ink" },
  "a non-string icon": { kind: "quote", quote: "Nobody.", icon: 42 },
  "a titleIcon that is not a string": {
    kind: "receipt",
    titleIcon: false,
    rows: [{ k: "a", v: "b" }],
  },
  "a table cell tone outside the set": {
    kind: "table",
    columns: [{ label: "a" }],
    rows: [{ cells: [{ v: "x", tone: "dim" }] }],
  },
  "one comparison column": {
    kind: "comparison",
    columns: [{ label: "a" }],
    rows: [{ label: "r", cells: ["1"] }],
  },
  "a lat with no lon": { kind: "map", places: [{ label: "Ithaca", lat: 38.4 }] },
  "a two-line suggestion": { kind: "suggestions", items: [{ label: "first line\nsecond line" }] },
  "an unknown kind": { kind: "gauge", value: "3" },
  // Bounds and closed objects next to the descriptions the compact form drops (#6504).
  "a tracker event naming its repository": {
    kind: "tracker",
    events: [
      {
        url: "https://github.com/odysseus/ithaca/issues/1",
        action: "opened",
        title: "Repair the raft",
        repository: "odysseus/ithaca",
      },
    ],
  },
  "a suggestion with an unknown key": {
    kind: "suggestions",
    items: [{ label: "What about the raft?", tone: "amber" }],
  },
  "a graph edge to a node it does not have": {
    kind: "graph",
    nodes: [{ label: "Ithaca" }, { label: "Troy" }],
    edges: [[0, 2]],
  },
  "twenty-one supporting files": {
    kind: "files",
    items: Array.from({ length: 21 }, (_, i) => ({ path: `notes/voyage-${i}.md` })),
  },
  "a track with no source path": { kind: "track", source: {} },
};

/** What a parse says, in a form two parses can be compared by. */
function verdict(schema: typeof SHOW_BLOCK_INPUT_SCHEMA, block: unknown) {
  const parsed = schema.safeParse({ block });
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path })),
      };
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("the shipped form", () => {
  test("is SHOW_BLOCK_INPUT_SCHEMA itself, not a rebuilt copy", () => {
    expect(showBlockInputSchema(SHIPPED_SHOW_BLOCK_SCHEMA_FORM)).toBe(SHOW_BLOCK_INPUT_SCHEMA);
    expect(SHIPPED_SHOW_BLOCK_SCHEMA_FORM).toEqual(SCHEMA_ARMS["shared-trimmed"]);
    expect(SCHEMA_ARMS.flat).toEqual({ sharedDefinitions: false, restatedProse: true });
  });

  test("lists shared definitions, and the trimmed arm lists what production lists", async () => {
    // The selected shipped arm throws if it differs from the production
    // factory's listing, so resolving is the second half of this test.
    const shipped = JSON.stringify((await listedShowBlock("shared-trimmed")).inputSchema);
    expect(shipped).toContain('"oneOf"');
    expect(shipped).toContain("definitions");
    expect(shipped).toContain("$ref");
  });
});

describe("every form accepts exactly what the shipped form accepts", () => {
  test("the fixtures cover every kind, and use every field the forms rewrite", () => {
    const kinds = FIXTURES.map((block) => (block as { kind: string }).kind);
    expect([...kinds].sort()).toEqual([...BLOCK_KINDS].sort());
    const text = JSON.stringify(FIXTURES);
    // A valueTone ("dim" on a comparison column), an accent tone and an icon,
    // so the round trip below passes through each shared field.
    expect(text).toContain('"tone":"dim"');
    expect(text).toContain('"tone":"red"');
    expect(text).toContain('"icon":"wallet"');
  });

  test("the refused payloads are refused by the shipped form, each for a reason", () => {
    expect(Object.keys(REFUSED).length).toBeGreaterThan(0);
    for (const [name, block] of Object.entries(REFUSED)) {
      const result = verdict(SHOW_BLOCK_INPUT_SCHEMA, block);
      expect(result.ok, name).toBe(false);
      expect(result.issues?.length, name).toBeGreaterThan(0);
    }
  });

  for (const arm of SCHEMA_ARM_NAMES) {
    test(`${arm} parses every fixture and every refused payload as the shipped form does`, () => {
      const form = showBlockInputSchema(SCHEMA_ARMS[arm]);
      expect(form === SHOW_BLOCK_INPUT_SCHEMA).toBe(arm === "shared-trimmed");
      for (const block of FIXTURES) {
        const result = verdict(form, block);
        expect(result.ok).toBe(true);
        expect(result).toEqual(verdict(SHOW_BLOCK_INPUT_SCHEMA, block));
      }
      for (const [name, block] of Object.entries(REFUSED)) {
        expect(verdict(form, block), name).toEqual(verdict(SHOW_BLOCK_INPUT_SCHEMA, block));
      }
    });
  }
});

describe("each form says what it claims to", () => {
  test("shared: tone, valueTone and icon are defined once and referenced at all sixteen sites", async () => {
    const flat = (await listedShowBlock("flat")).inputSchema as JsonObject;
    const shared = (await listedShowBlock("shared")).inputSchema as JsonObject;
    const definitions = shared.definitions as JsonObject | undefined;
    expect(Object.keys(definitions ?? {}).sort()).toEqual(["icon", "tone", "valueTone"]);
    const text = JSON.stringify(shared);
    // Five valueTone sites, seven tone sites and four icon sites.
    expect(count(text, '{"allOf":[{"$ref":"#/definitions/valueTone"}]}')).toBe(5);
    expect(count(text, '{"allOf":[{"$ref":"#/definitions/tone"}]}')).toBe(7);
    expect(count(text, '{"allOf":[{"$ref":"#/definitions/icon"}]}')).toBe(4);
    // Resolving the references gives back the schema that ships.
    expect(dereference(shared)).toEqual(flat as Json);
    expect(text.length).toBeLessThan(JSON.stringify(flat).length);
  });

  test("shared-trimmed: drops the 23 restated descriptions and nothing else", async () => {
    const flat = (await listedShowBlock("flat")).inputSchema as JsonObject;
    const trimmed = dereference(
      (await listedShowBlock("shared-trimmed")).inputSchema as JsonObject,
    );
    const before = descriptions(flat);
    const after = descriptions(trimmed);
    const dropped = [...before.keys()].filter((text) => !after.has(text));
    // D47 classified 21 on eleven variants (1,564 characters); `map` and
    // `suggestions` add one each (165 and 63).
    expect(dropped.length).toBe(23);
    // Each costs `,"description":"…"` in the listing: its own object's length,
    // less the two braces, plus the comma before it.
    expect(
      dropped.reduce((sum, text) => sum + JSON.stringify({ description: text }).length - 1, 0),
    ).toBe(1792);
    // The shared docs are not restatements and survive.
    for (const kept of [...after.keys()].filter((text) => (before.get(text) ?? 0) > 1)) {
      expect(after.get(kept)).toBe(before.get(kept));
    }
    // Put the dropped descriptions back by removing them from the flat schema
    // instead: what is left must be the trimmed schema exactly.
    const strip = (node: Json): Json => {
      if (Array.isArray(node)) return node.map(strip);
      if (node === null || typeof node !== "object") return node;
      return Object.fromEntries(
        Object.entries(node)
          .filter(
            ([key, value]) =>
              !(key === "description" && typeof value === "string" && dropped.includes(value)),
          )
          .map(([key, value]) => [key, strip(value)]),
      );
    };
    expect(trimmed).toEqual(strip(flat));
  });
});

describe("shipped schema reference representation", () => {
  test("actual Claude factory MCP listing defines icon, tone and valueTone once", async () => {
    const { createShowBlockTool } =
      await import("../packages/ui-backend-claude/src/show-block-tool.ts");
    const schema = (await listedTool(createShowBlockTool())).inputSchema as JsonObject;
    expect((schema.properties as JsonObject).block).toBeDefined();
    expect(
      Object.keys((schema.definitions ?? {}) as JsonObject).sort(),
      "production Claude definitions must include all three registry ids",
    ).toEqual(["icon", "tone", "valueTone"]);
    expect(count(JSON.stringify(schema), '"$ref":"#/definitions/')).toBe(16);
  });
  test("actual Pi bridge factory parameters define icon, tone and valueTone once", async () => {
    const { createPiBridgeTools } = await import("../packages/ui-backend-pi/src/bridge-tools.ts");
    const tool = createPiBridgeTools({
      brainPath: "/tmp/odysseus-fixture",
      turn: { bridge: {} } as never,
    }).find((tool) => tool.name === "show_block")!;
    expect(tool).toBeDefined();
    const schema = tool.parameters as unknown as JsonObject;
    expect((schema.properties as JsonObject).block).toBeDefined();
    expect(
      Object.keys((schema.$defs ?? {}) as JsonObject).sort(),
      "production Pi definitions must include all three registry ids",
    ).toEqual(["icon", "tone", "valueTone"]);
    expect(count(JSON.stringify(schema), '"$ref":"#/$defs/')).toBe(16);
  });
});

/** `schema` with every local reference, bare or wrapped in `allOf`, replaced by its definition. */
const resolved = (schema: JsonObject): Json => {
  const definitions = (schema.definitions ?? {}) as JsonObject;
  const target = (node: Json): Json | undefined => {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return undefined;
    const keys = Object.keys(node);
    if (keys.length === 1 && typeof node.$ref === "string")
      return definitions[node.$ref.slice("#/definitions/".length)];
    const members = node.allOf;
    return keys.length === 1 && Array.isArray(members) && members.length === 1
      ? target(members[0]!)
      : undefined;
  };
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== "object") return node;
    const definition = target(node);
    if (definition !== undefined) return walk(definition);
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key]) => key !== "definitions")
        .map(([key, value]) => [key, walk(value)]),
    );
  };
  return walk(schema);
};

/** `node` with every `description` removed, at any depth. */
const undescribed = (node: Json): Json => {
  if (Array.isArray(node)) return node.map(undescribed);
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(key === "description" && typeof value === "string"))
      .map(([key, value]) => [key, undescribed(value)]),
  );
};

describe("the compact form (#6504)", () => {
  test("parses every fixture and every refused payload as the shipped form does", () => {
    // Built once: the lazy export and the factory hand back one schema.
    expect(showBlockInputSchema(COMPACT_SHOW_BLOCK_SCHEMA_FORM)).toBe(
      showBlockInputSchema({ ...COMPACT_SHOW_BLOCK_SCHEMA_FORM }),
    );
    expect(showBlockInputSchema(COMPACT_SHOW_BLOCK_SCHEMA_FORM)).not.toBe(SHOW_BLOCK_INPUT_SCHEMA);
    for (const block of FIXTURES) {
      const result = verdict(COMPACT_SHOW_BLOCK_INPUT_SCHEMA, block);
      expect(result.ok).toBe(true);
      expect(result).toEqual(verdict(SHOW_BLOCK_INPUT_SCHEMA, block));
    }
    for (const [name, block] of Object.entries(REFUSED))
      expect(verdict(COMPACT_SHOW_BLOCK_INPUT_SCHEMA, block), name).toEqual(
        verdict(SHOW_BLOCK_INPUT_SCHEMA, block),
      );
  });

  test("the Claude listing states the shipped schema's every constraint, with only its prose moved", async () => {
    const { createShowBlockTool } =
      await import("../packages/ui-backend-claude/src/show-block-tool.ts");
    const listed = await listedTool(createShowBlockTool(true));
    expect(listed.description).toBe(COMPACT_SHOW_BLOCK_DESCRIPTION);
    // Whole under the runtime's 2048-character cap on an MCP tool description.
    expect(COMPACT_SHOW_BLOCK_DESCRIPTION.length).toBeLessThanOrEqual(2048);
    const compact = listed.inputSchema as JsonObject;
    const shipped = (await listedTool(createShowBlockTool())).inputSchema as JsonObject;
    expect(Object.keys(compact.definitions as JsonObject).sort()).toEqual([
      "icon",
      "tone",
      "valueTone",
    ]);
    // Every site is a bare reference: the definition itself is optional.
    const text = JSON.stringify(compact);
    expect(count(text, '{"$ref":"#/definitions/valueTone"}')).toBe(5);
    expect(count(text, '{"$ref":"#/definitions/tone"}')).toBe(7);
    expect(count(text, '{"$ref":"#/definitions/icon"}')).toBe(4);
    expect(text).not.toContain("allOf");
    // Without prose, both resolve to one schema: types, bounds, required
    // fields and closed objects are the same.
    expect(undescribed(resolved(compact))).toEqual(undescribed(resolved(shipped)));
    // The prose: each variant states its kind's rules, and no field says anything else.
    const variants = ((compact.properties as JsonObject).block as JsonObject).oneOf as JsonObject[];
    expect(
      Object.fromEntries(
        variants.map((variant) => [
          ((variant.properties as JsonObject).kind as JsonObject).const as string,
          variant.description,
        ]),
      ),
    ).toEqual({ ...KIND_RULES });
    expect([...descriptions(compact).keys()].sort()).toEqual(
      [
        ...Object.values(KIND_RULES),
        (compact.definitions as JsonObject).valueTone as JsonObject,
        (compact.definitions as JsonObject).icon as JsonObject,
      ]
        .map((entry) => (typeof entry === "string" ? entry : (entry.description as string)))
        .sort(),
    );
    expect(text.length).toBeLessThan(JSON.stringify(shipped).length);
  });
});

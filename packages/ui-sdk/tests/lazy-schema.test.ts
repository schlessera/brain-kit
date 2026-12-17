import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { lazySchema, unwrapSchema } from "../src/lazy-schema.js";
import { calendarRespondComment } from "@schlessera/brain-common/internal/google-operations";
import { BLOCK_KINDS, BLOCK_SCHEMA } from "../src/tool-contracts/block-schemas.js";
import {
  serverConversationWorkSchema,
  serverHelloSchema,
  serverMessageSchema,
  serverSessionHistorySchema,
} from "../src/schemas.js";

describe("lazySchema", () => {
  test("defers factory execution until first property access and builds once", () => {
    let calls = 0;
    const schema = lazySchema(() => {
      calls++;
      return z.object({ island: z.string(), oars: z.number().int().positive() });
    });

    expect(calls).toBe(0);
    expect(schema.safeParse({ island: "Ithaca", oars: 12 }).success).toBe(true);
    expect(calls).toBe(1);
    expect(schema.safeParse({ island: "Ithaca", oars: 0 }).success).toBe(false);
    expect(Object.keys(schema.shape)).toEqual(["island", "oars"]);
    expect(calls).toBe(1);
  });

  test("unwraps nested lazy schemas and matches z.toJSONSchema output", () => {
    const inner = lazySchema(() => z.object({ captain: z.string() }));
    const outer = lazySchema(() => z.object({ ship: inner, crew: z.array(inner) }));
    const eager = z.object({
      ship: z.object({ captain: z.string() }),
      crew: z.array(z.object({ captain: z.string() })),
    });

    expect(unwrapSchema(outer)).toBeInstanceOf(z.ZodType);
    expect(z.toJSONSchema(outer)).toEqual(z.toJSONSchema(eager));
  });

  test("preserves z.toJSONSchema identity and metadata for wrapper schemas and exported lazy schemas", () => {
    const cases: Array<
      [string, () => z.ZodTypeAny, Parameters<typeof z.toJSONSchema>[1] | undefined]
    > = [
      ["optional+describe", () => z.string().optional().describe("opt desc"), undefined],
      ["nullable+describe", () => z.string().nullable().describe("null desc"), undefined],
      ["default+describe", () => z.string().default("ithaca").describe("def desc"), undefined],
      ["catch+describe", () => z.string().catch("fallback").describe("catch desc"), undefined],
      ["readonly+describe", () => z.object({ a: z.number() }).readonly().describe("ro"), undefined],
      ["pipe+input", () => z.string().pipe(z.string().min(1)).describe("pipe"), { io: "input" }],
      [
        "transform+input",
        () =>
          z
            .string()
            .transform((s) => s.length)
            .describe("tx"),
        { io: "input" },
      ],
      ["record+describe", () => z.record(z.string(), z.number()).describe("rec"), undefined],
      [
        "object+meta",
        () => z.object({ a: z.string() }).meta({ title: "Obj", description: "d" }),
        undefined,
      ],
    ];
    for (const [label, build, opts] of cases) {
      const eager = z.toJSONSchema(build(), opts);
      const lazy = z.toJSONSchema(lazySchema(build), opts);
      expect(lazy, `direct ${label}`).toEqual(eager);
      expect(
        z.toJSONSchema(z.object({ field: lazySchema(build) }), opts),
        `nested ${label}`,
      ).toEqual(z.toJSONSchema(z.object({ field: build() }), opts));
    }

    expect(z.toJSONSchema(serverConversationWorkSchema, { io: "input" })).toEqual(
      z.toJSONSchema(unwrapSchema(serverConversationWorkSchema), { io: "input" }),
    );
    expect(z.toJSONSchema(calendarRespondComment)).toEqual(
      z.toJSONSchema(unwrapSchema(calendarRespondComment)),
    );
    expect(z.toJSONSchema(z.object({ comment: calendarRespondComment }))).toEqual(
      z.toJSONSchema(z.object({ comment: unwrapSchema(calendarRespondComment) })),
    );
  });

  test("forwards Object.defineProperty and deleteProperty to the real schema", () => {
    const schema = lazySchema(() => z.object({ title: z.string() }));
    const original = schema.safeParse;
    let intercepted = 0;

    Object.defineProperty(schema, "safeParse", {
      configurable: true,
      value: (input: unknown) => {
        intercepted++;
        return original(input);
      },
    });
    try {
      expect(schema.safeParse({ title: "Odyssey" }).success).toBe(true);
      expect(intercepted).toBe(1);
    } finally {
      delete (schema as unknown as Record<string, unknown>).safeParse;
    }
    expect(schema.safeParse({ title: "Odyssey" }).success).toBe(true);
    expect(intercepted).toBe(1);
  });

  test("BLOCK_KINDS matches BLOCK_SCHEMA union variants in exact order", () => {
    const unionKinds = BLOCK_SCHEMA.options.map((opt) => {
      const shape = (opt as z.ZodObject<{ kind: z.ZodLiteral<string> }>).shape;
      return shape.kind.value;
    });
    expect<string[]>([...BLOCK_KINDS]).toEqual(unionKinds);
  });

  test("exported wire schemas preserve z.toJSONSchema parity (no Transforms error or empty {} degradation)", () => {
    const helloSchema = z.toJSONSchema(serverHelloSchema) as {
      properties?: Record<string, Record<string, unknown>>;
    };
    expect(helloSchema.properties?.safetyCapabilities).toBeDefined();
    expect(Object.keys(helloSchema.properties?.safetyCapabilities ?? {})).not.toEqual([]);
    expect(helloSchema.properties?.sessionDraftLimits).toBeDefined();
    expect(Object.keys(helloSchema.properties?.sessionDraftLimits ?? {})).not.toEqual([]);

    const helloInput = z.toJSONSchema(serverHelloSchema, { io: "input" }) as {
      properties?: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(helloInput.properties?.safetyCapabilities ?? {})).not.toEqual([]);

    const historySchema = z.toJSONSchema(serverSessionHistorySchema, {
      io: "input",
      unrepresentable: "any",
    }) as {
      properties?: {
        stateRoom?: Record<string, unknown>;
        messages?: { items?: { properties?: Record<string, Record<string, unknown>> } };
      };
    };
    expect(historySchema.properties?.stateRoom).toBeDefined();
    expect(Object.keys(historySchema.properties?.stateRoom ?? {})).not.toEqual([]);
    const msgProps = historySchema.properties?.messages?.items?.properties;
    expect(Object.keys(msgProps?.files ?? {})).not.toEqual([]);
    expect(Object.keys(msgProps?.blocks ?? {})).not.toEqual([]);
    expect(Object.keys(msgProps?.failure ?? {})).not.toEqual([]);
    expect(Object.keys(msgProps?.journal ?? {})).not.toEqual([]);
  });

  test("serverMessageSchema validates optional history fields fail-closed and preserves catchUndefined semantics", () => {
    // Valid history frame without optional heavy fields passes cleanly.
    const minimal = serverMessageSchema.safeParse({
      type: "session_history",
      sessionId: "ithaca",
      messages: [{ role: "user", content: "Check the harbour", toolCalls: [] }],
    });
    expect(minimal.success).toBe(true);

    // Invalid strict deferred field (`blocks`) fails closed.
    const badBlocks = serverMessageSchema.safeParse({
      type: "session_history",
      sessionId: "ithaca",
      messages: [
        {
          role: "assistant",
          content: "Chart",
          toolCalls: [],
          blocks: [{ partIndex: -1, start: 0, end: 5, confidence: 2, block: { kind: "unknown" } }],
        },
      ],
    });
    expect(badBlocks.success).toBe(false);

    // Corrupted `catchUndefined` field (`failure`) is dropped to undefined rather than dropping history.
    const badFailure = serverMessageSchema.safeParse({
      type: "session_history",
      sessionId: "ithaca",
      messages: [
        {
          role: "assistant",
          content: "Chart",
          toolCalls: [],
          failure: { errorClass: 12345 },
        },
      ],
    });
    expect(badFailure.success).toBe(true);
    if (badFailure.success && badFailure.data.type === "session_history") {
      expect(badFailure.data.messages[0]?.failure).toBeUndefined();
    }
  });
});

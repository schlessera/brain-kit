import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { lazySchema, unwrapSchema } from "../src/lazy-schema.js";
import { BLOCK_KINDS, BLOCK_SCHEMA } from "../src/tool-contracts/block-schemas.js";
import { serverMessageSchema } from "../src/schemas.js";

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

  test("deferredOptional validates present fields fail-closed and preserves catchUndefined semantics", () => {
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

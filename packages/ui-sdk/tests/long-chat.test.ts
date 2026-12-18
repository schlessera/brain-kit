import { describe, expect, test } from "bun:test";
import {
  approximateTokens,
  longChatCopy,
  longChatNotice,
  longChatStep,
  type ContextSizeObservation,
} from "../src/protocol.js";
import { contextSizeObservationSchema, serverResultSchema } from "../src/schemas.js";

/** The long-chat notice's rules (#5695): `docs/decisions/long-chat-notice.md`. */
const T0 = Date.UTC(2026, 6, 12, 9, 41);
const MINUTE = 60_000;
const at = (promptTokens: number, extra: Partial<ContextSizeObservation> = {}) => ({
  promptTokens,
  baselineTokens: 82_000,
  observedAt: T0,
  ...extra,
});

describe("size trigger", () => {
  test("with an 82K baseline, 181,999 tokens shows nothing and 182,000 shows the notice", () => {
    expect(longChatNotice(at(181_999), undefined, T0)).toBeNull();
    expect(longChatNotice(at(182_000), undefined, T0)).toEqual({ step: 1, variant: "size" });
  });

  test("steps re-arm at each doubling of the excess", () => {
    expect(
      [181_999, 182_000, 281_999, 282_000, 481_999, 482_000, 882_000].map((n) =>
        longChatStep(at(n)),
      ),
    ).toEqual([0, 1, 1, 2, 2, 3, 4]);
  });

  test("a dismissal at the first step holds until baseline + 200K, and again until + 400K", () => {
    const dismissed = 1;
    expect(longChatNotice(at(182_000), dismissed, T0)).toBeNull();
    expect(longChatNotice(at(281_999), dismissed, T0)).toBeNull();
    expect(longChatNotice(at(282_000), dismissed, T0)).toEqual({ step: 2, variant: "size" });
    const again = 2;
    expect(longChatNotice(at(481_999), again, T0)).toBeNull();
    expect(longChatNotice(at(482_000), again, T0)).toEqual({ step: 3, variant: "size" });
  });

  test("a fresh chat at its own baseline never shows the notice, idle or not", () => {
    for (const now of [T0, T0 + 6 * MINUTE, T0 + 30 * 24 * 60 * MINUTE])
      expect(longChatNotice(at(82_000), undefined, now)).toBeNull();
    expect(
      longChatNotice(at(82_000, { cacheLifetimeMs: 3_600_000 }), undefined, T0 + 2 * 60 * MINUTE),
    ).toBeNull();
  });

  test("an unknown observation shows nothing", () => {
    expect(longChatNotice(undefined, undefined, T0)).toBeNull();
  });
});

describe("idle trigger", () => {
  test("with a 1h lifetime observed, a 30-minute-idle session is not idle; past the hour it is", () => {
    const hour = at(182_000, { cacheLifetimeMs: 60 * MINUTE });
    expect(longChatNotice(hour, undefined, T0 + 30 * MINUTE)).toEqual({ step: 1, variant: "size" });
    expect(longChatNotice(hour, undefined, T0 + 61 * MINUTE)).toEqual({ step: 1, variant: "idle" });
  });

  test("with no lifetime observed, the 5-minute fallback applies", () => {
    expect(longChatNotice(at(182_000), undefined, T0 + 5 * MINUTE)?.variant).toBe("size");
    expect(longChatNotice(at(182_000), undefined, T0 + 5 * MINUTE + 1)?.variant).toBe("idle");
  });

  test("below the current step an idle session shows nothing", () => {
    expect(longChatNotice(at(181_999), undefined, T0 + 60 * MINUTE)).toBeNull();
  });

  test("a dismissal of either variant holds the idle notice too, until the next step", () => {
    const later = T0 + 10 * MINUTE;
    expect(longChatNotice(at(182_000), undefined, later)).toEqual({ step: 1, variant: "idle" });
    expect(longChatNotice(at(182_000), 1, later)).toBeNull();
    expect(longChatNotice(at(282_000), 1, later)).toEqual({ step: 2, variant: "idle" });
  });

  test("a running turn is never idle: its own requests keep the cache warm", () => {
    const later = T0 + 10 * MINUTE;
    expect(longChatNotice(at(182_000), undefined, later, true)).toEqual({
      step: 1,
      variant: "size",
    });
    expect(longChatNotice(at(182_000), 1, later, true)).toBeNull();
  });
});

describe("copy", () => {
  test("states the token figure and the session's own starting size, never money", () => {
    expect(longChatCopy(at(720_000), false)).toBe(
      "This chat re-reads about 720K tokens with every message. A new conversation starts from about 80K.",
    );
    expect(longChatCopy(at(720_000), true)).toBe(
      "The provider's cache for this chat has expired, so the next message re-reads about 720K tokens from scratch. A new conversation starts from about 80K.",
    );
    expect(longChatCopy(at(720_000), false)).not.toMatch(/\$|USD|cost/);
  });

  test("rounds token figures the way the notice says them", () => {
    expect(
      [640, 4_400, 82_000, 181_999, 994_999, 995_000, 1_250_000].map(approximateTokens),
    ).toEqual(["640", "4K", "80K", "180K", "990K", "1M", "1.3M"]);
  });
});

describe("wire", () => {
  test("a malformed observation is unknown without discarding its frame", () => {
    const frame = {
      type: "result",
      sessionId: "odysseus-ithaca",
      numTurns: 1,
      durationMs: 1,
      isError: false,
    };
    for (const contextSize of [
      { promptTokens: -1, baselineTokens: 82_000, observedAt: T0 },
      { promptTokens: 182_000, baselineTokens: 0, observedAt: T0 },
      { promptTokens: 182_000, baselineTokens: 82_000, observedAt: T0, cacheLifetimeMs: 0 },
      { promptTokens: 182_000, baselineTokens: 82_000, observedAt: T0, ageMs: -1 },
      "182K",
    ]) {
      const parsed = serverResultSchema.parse({ ...frame, contextSize });
      expect(parsed.contextSize).toBeUndefined();
      expect(parsed.sessionId).toBe("odysseus-ithaca");
    }
    expect(contextSizeObservationSchema.parse(at(182_000))).toEqual(at(182_000));
  });
});

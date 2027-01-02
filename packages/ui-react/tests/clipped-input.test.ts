import { describe, expect, test } from "bun:test";
import { shrinkForReplication } from "../../ui-server/src/ws/shrink.js";
import { sameSavedInput } from "../src/lib/clipped-input.js";

// History saves only the head of a long input. The host's own cut makes every
// saved copy here, so a change to its bounds or its mark fails these tests.
const cut = <T>(input: T, bytes: number) => shrinkForReplication({ input }, bytes).input;
const long = (text: string, count: number) => `${text} `.repeat(count);

describe("an input that history cut", () => {
  const list = Array.from({ length: 900 }, (_, i) => ({ oar: i, note: long("row", 30) }));
  const fields = Object.fromEntries(list.map((item) => [`oar${item.oar}`, item]));
  const inputs = { text: { path: "log.md", content: long("Ithaca", 60_000) }, list, fields };
  for (const [name, input] of Object.entries(inputs)) {
    for (const bytes of [60_000, 20_000, 8_000]) {
      test(`matches its full ${name} at ${bytes} bytes, and no changed one`, () => {
        const saved = cut(input, bytes);
        expect(saved).not.toEqual(input);
        expect(sameSavedInput(saved, input)).toBe(true);
        const [key, first] = Object.entries(input)[0]!;
        const changed = Array.isArray(input) ? ["mast", ...input.slice(1)] : { ...input, [key]: 1 };
        expect(first).not.toBe(1);
        expect(sameSavedInput(saved, changed)).toBe(false);
      });
    }
  }

  test("matches a copy the host cut less", () => {
    const { text } = inputs;
    expect(sameSavedInput(cut(text, 5_000), cut(text, 100_000))).toBe(true);
  });

  test("a different length or kept text is another input", () => {
    const { text } = inputs;
    const saved = cut(text, 20_000);
    expect(sameSavedInput(saved, { ...text, content: `${text.content}!` })).toBe(false);
    expect(sameSavedInput(saved, { ...text, content: `!${text.content.slice(1)}` })).toBe(false);
  });

  test("a shorter list, field set or text without the host's cut is another input", () => {
    for (const [saved, input] of [
      [["a"], ["a", "b"]],
      [list.slice(0, 5), list],
      [{ path: "a" }, { path: "a", limit: 2 }],
      [{}, { path: "a" }],
      ["Itha", "Ithaca"],
      [{ a: ["x"] }, { a: { 0: "x" } }],
      [null, {}],
      // Two bounds never belong to one replay.
      [
        [list.slice(0, 16), list.slice(0, 32)],
        [list, list],
      ],
      // Neither does a list that is longer than the bound beside it.
      [
        [list.slice(0, 40), list.slice(0, 16)],
        [list.slice(0, 40), list],
      ],
    ] as const)
      expect(sameSavedInput(saved, input), JSON.stringify(saved).slice(0, 60)).toBe(false);
  });
});

/** Offline checks of the browser access setting (#3123). */
import { describe, expect, test } from "bun:test";
import { type AccessAnswer, type AccessSetting, BrowserAccess } from "./live-browser/access.js";

describe("browser access", () => {
  const access = (setting: AccessSetting, answer: AccessAnswer | (() => Promise<AccessAnswer>)) => {
    const policy = { setting, revision: 1 };
    let asked = 0;
    const gate = new BrowserAccess(
      () => policy,
      async () => {
        asked++;
        return typeof answer === "function" ? answer() : answer;
      },
    );
    return { policy, gate, asked: () => asked };
  };

  test("never and always decide without asking", async () => {
    const never = access("never", "allow");
    const open = access("always", "decline");
    expect([await never.gate.admit("o", "c"), await open.gate.admit("o", "c")]).toEqual([
      false,
      true,
    ]);
    expect(never.asked() + open.asked()).toBe(0);
  });

  test.each([
    ["decline"],
    [null],
    [
      async () => {
        throw new Error("gone");
      },
    ],
  ] as const)("answer %p is not a grant", async (answer) => {
    expect(await access("ask", answer as AccessAnswer).gate.admit("o", "c")).toBe(false);
  });

  test("a grant covers one owner's chat until the policy changes or it is revoked", async () => {
    const { gate, policy, asked } = access("ask", "allow");
    await gate.admit("o", "c");
    await gate.admit("o", "c");
    expect(asked()).toBe(1);
    await gate.admit("o", "other");
    expect(asked()).toBe(2);
    policy.revision++;
    await gate.admit("o", "other");
    expect(asked()).toBe(3);
    gate.revoke();
    await gate.admit("o", "other");
    expect(asked()).toBe(4);
    policy.setting = "never";
    expect(await gate.admit("o", "other")).toBe(false);
  });

  test("an answer given under a policy that has since changed is not a grant", async () => {
    const pending = Promise.withResolvers<AccessAnswer>();
    const { gate, policy } = access("ask", () => pending.promise);
    const admitted = gate.admit("o", "c");
    policy.revision++;
    pending.resolve("allow");
    expect(await admitted).toBe(false);
  });
});

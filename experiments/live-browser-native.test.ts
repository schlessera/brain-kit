/** Offline checks of the shared computer-use executor and its adapters (#3122). */
import { describe, expect, test } from "bun:test";
import type { CDPSession } from "puppeteer-core";
import {
  CLAUDE_LIMIT,
  Executor,
  OPENAI_LIMIT,
  Sizing,
  type Step,
} from "./live-browser/executor.js";
import {
  fromClaude,
  fromOpenAI,
  HALTED,
  NOT_APPROVED,
  runClaudeTurn,
  runOpenAICall,
  TAKEN_OVER,
} from "./live-browser/native.js";

const PNG = Buffer.from("argo").toString("base64");
/** Records commands instead of sending them to a browser. */
function recorder() {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const cdp = {
    send: async (method: string, params: Record<string, unknown> = {}) => {
      sent.push({ method, params });
      if (method === "Page.getLayoutMetrics")
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 } };
      return method === "Page.captureScreenshot" ? { data: PNG } : {};
    },
  } as unknown as CDPSession;
  return { sent, cdp, input: () => sent.filter((s) => s.method.startsWith("Input.")) };
}
const always: Step = async (command) => {
  await command();
  return true;
};

describe("screenshot sizing", () => {
  test("a page within the limits keeps its pixels", () => {
    expect(new Sizing({ width: 1280, height: 800 }, CLAUDE_LIMIT)).toMatchObject({
      width: 1280,
      height: 800,
    });
  });

  test.each([
    [3840, 2160],
    [2400, 2400],
  ])("both published limits hold for a %px%p page", (width, height) => {
    const sizing = new Sizing({ width, height }, CLAUDE_LIMIT);
    expect(Math.max(sizing.width, sizing.height)).toBeLessThanOrEqual(2576);
    expect(Math.ceil(sizing.width / 28) * Math.ceil(sizing.height / 28)).toBeLessThanOrEqual(4784);
  });

  test("screenshot positions map to the page and back", () => {
    const sizing = new Sizing({ width: 1600, height: 1000 }, OPENAI_LIMIT, 1280);
    expect(sizing.toPage({ x: 1279, y: 799 })).toEqual({ x: 1599.375, y: 999.375 });
    for (const point of [
      { x: 0, y: 0 },
      { x: 641, y: 333 },
      { x: 1279, y: 799 },
    ])
      expect(sizing.fromPage(sizing.toPage(point))).toEqual(point);
    expect(() => sizing.toPage({ x: 1280, y: 0 })).toThrow("outside the 1280x800 screenshot");
  });
});

describe("native vocabularies", () => {
  const executor = (cdp: CDPSession) =>
    new Executor(() => cdp, new Sizing({ width: 1280, height: 800 }, CLAUDE_LIMIT));
  const click = { id: "a", name: "left_click", input: { coordinate: [10, 20] } };
  const call = (actions: object[], checks: object[] = []) =>
    ({
      id: "c",
      call_id: "call",
      type: "computer_call",
      status: "completed",
      pending_safety_checks: checks,
      actions,
    }) as never;

  test("equal requests from both providers become the same action", () => {
    expect(fromClaude("left_click", { coordinate: [10, 20], text: "ctrl+shift" })).toEqual({
      ...fromOpenAI({ type: "click", button: "left", x: 10, y: 20, keys: ["ctrl", "shift"] }),
      at: { x: 10, y: 20 },
    } as never);
    expect(
      fromClaude("scroll", { coordinate: [1, 2], scroll_direction: "up", scroll_amount: 3 }),
    ).toMatchObject({ dx: 0, dy: -300 });
    expect(() => fromOpenAI({ type: "click", button: "back", x: 1, y: 1 })).toThrow(
      "Unsupported mouse button back",
    );
    expect(() => fromClaude("open_terminal", {})).toThrow("Unsupported computer action");
  });

  test("a failed Claude block halts the rest, and every block is answered", async () => {
    const { cdp, input } = recorder();
    const results = await runClaudeTurn(
      [
        { ...click, input: { coordinate: [5000, 0] } },
        { ...click, id: "b" },
      ],
      executor(cdp),
      always,
    );
    expect(results.map((r) => [r.tool_use_id, r.is_error])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    expect(results[1]!.content).toBe(HALTED);
    expect(input()).toHaveLength(0);
  });

  test("a screenshot waits while a click replaces the page, but other errors stop it", async () => {
    const failing = (message: string, times: number, step = always) => {
      const { cdp } = recorder();
      const real = cdp.send.bind(cdp) as (method: string, params?: object) => Promise<unknown>;
      let left = times;
      const send = async (method: string, params?: object) => {
        if (method === "Page.captureScreenshot" && left-- > 0) throw new Error(message);
        return real(method, params);
      };
      return executor({ send } as unknown as CDPSession).run({ kind: "screenshot" }, step);
    };
    expect(await failing("Not attached to an active page", 2)).toEqual({ image: PNG });
    let attempts = 0;
    const takenOver: Step = async (command) => ++attempts < 2 && always(command);
    expect(await failing("Not attached to an active page", 1, takenOver).catch(String)).toContain(
      "Error",
    );
    expect(attempts).toBe(2);
    expect(await failing("Target closed", 1)).toEqual({ image: PNG });
    expect(await failing("Session closed", 1).catch(String)).toContain("Session closed");
  });

  test("an unapproved action sends nothing", async () => {
    const { cdp, input } = recorder();
    const results = await runClaudeTurn([click], executor(cdp), always, async () => false);
    expect(results[0]).toMatchObject({ is_error: true, content: NOT_APPROVED });
    expect(input()).toHaveLength(0);
  });

  test("takeover in the middle of a click is reported, not repeated", async () => {
    const { cdp, input } = recorder();
    let steps = 0;
    const results = await runClaudeTurn([click], executor(cdp), async (command) => {
      if (++steps > 2) return false;
      await command();
      return true;
    });
    expect(results[0]).toMatchObject({ is_error: true, content: TAKEN_OVER });
    expect(input().map((s) => s.params.type)).toEqual(["mouseMoved", "mousePressed"]);
  });

  test("open OpenAI safety checks stop the call before any action", async () => {
    const { cdp, sent } = recorder();
    const check = { id: "s1", code: "x", message: "Look first" };
    const request = call([{ type: "click", button: "left", x: 1, y: 1 }], [check]);
    expect(await runOpenAICall(request, executor(cdp), always)).toEqual({
      status: "safety-checks",
      checks: [check],
    });
    expect(sent).toHaveLength(0);
    expect(await runOpenAICall(request, executor(cdp), always, undefined, [check])).toMatchObject({
      status: "answered",
      items: [{ acknowledged_safety_checks: [check] }],
    });
  });

  test("a failed OpenAI action is told to the model beside the screenshot", async () => {
    const { cdp, input } = recorder();
    const answer = await runOpenAICall(
      call([
        { type: "click", button: "back", x: 1, y: 1 },
        { type: "type", text: "no" },
      ]),
      executor(cdp),
      always,
    );
    expect(answer).toMatchObject({
      status: "answered",
      items: [
        { type: "computer_call_output" },
        { role: "user", content: expect.stringContaining("Action 1 (click)") },
      ],
    });
    expect(input()).toHaveLength(0);
  });
});

/**
 * One executor for two native computer-use vocabularies (#3122).
 *
 * Both adapters produce the same actions. Screenshot sizing and the way back
 * from screenshot pixels to page pixels exist only in `Sizing`.
 */
import type { CDPSession } from "puppeteer-core";

export interface Point {
  x: number;
  y: number;
}
export type Button = "left" | "right" | "middle";
export type Action =
  | { kind: "screenshot" }
  | { kind: "zoom"; from: Point; to: Point }
  | { kind: "click"; at?: Point; button: Button; count: number; hold: string[] }
  | { kind: "press" | "release" }
  | { kind: "drag"; path: Point[]; hold: string[] }
  | { kind: "move"; at: Point; hold: string[] }
  | { kind: "position" }
  | { kind: "scroll"; at?: Point; dx: number; dy: number; hold: string[] }
  | { kind: "type"; text: string }
  | { kind: "key"; keys: string[]; repeat: number }
  | { kind: "hold"; keys: string[]; seconds: number }
  | { kind: "wait"; seconds: number };
export type Output = { image?: string; text?: string };

export class ActionError extends Error {}
/** The lock moved on, so nothing further from this action may reach the page. */
export class Interrupted extends Error {}

export interface ImageLimit {
  edge: number;
  patch: number;
  patches: number;
}
/** Published limits read on 2026-12-30; see the investigation report. */
export const CLAUDE_LIMIT: ImageLimit = { edge: 2576, patch: 28, patches: 4784 };
export const OPENAI_LIMIT: ImageLimit = { edge: 65_535, patch: 32, patches: 30_000 };

export class Sizing {
  readonly scale: number;
  readonly width: number;
  readonly height: number;

  constructor(
    readonly page: { width: number; height: number },
    readonly limit: ImageLimit,
    maxEdge = Infinity,
  ) {
    let scale = Math.min(
      1,
      maxEdge / Math.max(page.width, page.height),
      limit.edge / Math.max(page.width, page.height),
    );
    while (!this.#fits(page.width * scale, page.height * scale)) scale *= 0.99;
    this.scale = scale;
    this.width = Math.round(page.width * scale);
    this.height = Math.round(page.height * scale);
  }

  #fits(width: number, height: number): boolean {
    return (
      Math.ceil(width / this.limit.patch) * Math.ceil(height / this.limit.patch) <=
      this.limit.patches
    );
  }

  toPage(point: Point): Point {
    if (!(point.x >= 0 && point.x < this.width && point.y >= 0 && point.y < this.height))
      throw new ActionError(
        `(${point.x}, ${point.y}) is outside the ${this.width}x${this.height} screenshot`,
      );
    // Aim at the middle of the screenshot pixel, which covers several page pixels.
    return {
      x: ((point.x + 0.5) * this.page.width) / this.width,
      y: ((point.y + 0.5) * this.page.height) / this.height,
    };
  }

  fromPage(point: Point): Point {
    return {
      x: Math.floor((point.x * this.width) / this.page.width),
      y: Math.floor((point.y * this.height) / this.page.height),
    };
  }

  /** Largest zoom of a page region that still fits a normal screenshot. */
  zoom(width: number, height: number): number {
    return Math.min(this.width / width, this.height / height);
  }
}

const NAMED: Record<string, [key: string, code: string, keyCode: number]> = {
  enter: ["Enter", "Enter", 13],
  tab: ["Tab", "Tab", 9],
  escape: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8],
  delete: ["Delete", "Delete", 46],
  space: [" ", "Space", 32],
  home: ["Home", "Home", 36],
  end: ["End", "End", 35],
  pageup: ["PageUp", "PageUp", 33],
  pagedown: ["PageDown", "PageDown", 34],
  up: ["ArrowUp", "ArrowUp", 38],
  down: ["ArrowDown", "ArrowDown", 40],
  left: ["ArrowLeft", "ArrowLeft", 37],
  right: ["ArrowRight", "ArrowRight", 39],
  shift: ["Shift", "ShiftLeft", 16],
  control: ["Control", "ControlLeft", 17],
  alt: ["Alt", "AltLeft", 18],
  meta: ["Meta", "MetaLeft", 91],
};
const ALIASES: Record<string, string> = {
  return: "enter",
  esc: "escape",
  del: "delete",
  ctrl: "control",
  option: "alt",
  super: "meta",
  cmd: "meta",
  command: "meta",
  win: "meta",
  page_up: "pageup",
  page_down: "pagedown",
  prior: "pageup",
  next: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
};
const MODIFIER: Record<string, number> = { alt: 1, control: 2, meta: 4, shift: 8 };

export function parseKeys(keys: string[]): string[] {
  return keys.map((raw) => {
    const lower = raw.toLowerCase();
    const name = ALIASES[lower] ?? lower;
    if (name in NAMED) return name;
    if ([...raw].length === 1) return raw;
    throw new ActionError(`Unknown key ${JSON.stringify(raw)}`);
  });
}

export type Step = (command: () => Promise<unknown>) => Promise<boolean>;

export class Executor {
  #cursor: Point = { x: 0, y: 0 };
  #button: Button | null = null;
  #held: string[] = [];

  constructor(
    private readonly cdp: () => CDPSession,
    readonly sizing: Sizing,
    /** Longest hold or wait. The vendors allow more. */
    private readonly maxSeconds = 10,
  ) {}

  /** Every browser command goes through `step`, so takeover stops the rest. */
  async run(action: Action, step: Step): Promise<Output> {
    const send = async (
      method: "Input.dispatchMouseEvent" | "Input.dispatchKeyEvent" | "Input.insertText",
      params: object,
    ) => {
      if (!(await step(() => this.cdp().send(method, params as never)))) throw new Interrupted();
    };
    const mouse = (type: string, extra: object = {}) =>
      send("Input.dispatchMouseEvent", {
        type,
        ...this.#cursor,
        modifiers: this.#modifiers(),
        button: this.#button ?? "none",
        buttons: this.#button === "left" ? 1 : 0,
        ...extra,
      });
    const move = async (point: Point | undefined) => {
      if (!point) return;
      this.#cursor = this.sizing.toPage(point);
      await mouse("mouseMoved");
    };
    const key = async (name: string, down: boolean) => {
      const [value, code, keyCode] = NAMED[name] ?? [
        name,
        `Key${name.toUpperCase()}`,
        name.toUpperCase().charCodeAt(0),
      ];
      if (down) this.#held.push(name);
      else this.#held = this.#held.filter((held) => held !== name);
      const text =
        value === "Enter"
          ? "\r"
          : value.length === 1 && !(this.#modifiers() & 7)
            ? value
            : undefined;
      await send("Input.dispatchKeyEvent", {
        type: down ? (text ? "keyDown" : "rawKeyDown") : "keyUp",
        key: value,
        code,
        windowsVirtualKeyCode: keyCode,
        modifiers: this.#modifiers(),
        ...(down && text ? { text } : {}),
        // Editing shortcuts need the command name; the key alone does nothing.
        ...(down && this.#held.includes("control") && value.toLowerCase() === "a"
          ? { commands: ["selectAll"] }
          : {}),
      });
    };
    const holding = async (names: string[], work: () => Promise<void>) => {
      const keys = parseKeys(names);
      for (const name of keys) await key(name, true);
      await work();
      for (const name of keys.reverse()) await key(name, false);
    };
    const pause = async (seconds: number) => {
      if (!(seconds >= 0 && seconds <= this.maxSeconds))
        throw new ActionError(`Duration must be 0 to ${this.maxSeconds} seconds`);
      const until = performance.now() + seconds * 1000;
      do {
        if (!(await step(() => Bun.sleep(Math.min(50, Math.max(0, until - performance.now()))))))
          throw new Interrupted();
      } while (performance.now() < until);
    };

    switch (action.kind) {
      case "screenshot":
        return { image: await this.#capture(step) };
      case "zoom": {
        const a = this.sizing.toPage(action.from);
        const b = this.sizing.toPage({ x: action.to.x - 1, y: action.to.y - 1 });
        if (b.x <= a.x || b.y <= a.y) throw new ActionError("Zoom region is empty");
        return {
          image: await this.#capture(step, { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y }),
        };
      }
      case "position": {
        const at = this.sizing.fromPage(this.#cursor);
        return { text: `X=${at.x}, Y=${at.y}` };
      }
      case "move":
        await holding(action.hold, () => move(action.at));
        return {};
      case "click":
        await holding(action.hold, async () => {
          await move(action.at);
          for (let count = 1; count <= action.count; count++) {
            this.#button = action.button;
            const buttons = { left: 1, right: 2, middle: 4 }[action.button];
            await mouse("mousePressed", { clickCount: count, buttons });
            await mouse("mouseReleased", { clickCount: count, buttons: 0 });
            this.#button = null;
          }
        });
        return {};
      case "press":
        if (this.#button) throw new ActionError("The left button is already down");
        this.#button = "left";
        await mouse("mousePressed", { clickCount: 1 });
        return {};
      case "release":
        if (!this.#button) throw new ActionError("The left button is not down");
        await mouse("mouseReleased", { clickCount: 1, buttons: 0 });
        this.#button = null;
        return {};
      case "drag": {
        const [first, ...rest] = action.path;
        if (!first || rest.length === 0) throw new ActionError("A drag needs at least two points");
        action.path.forEach((point) => this.sizing.toPage(point));
        await holding(action.hold, async () => {
          await move(first);
          this.#button = "left";
          await mouse("mousePressed", { clickCount: 1 });
          for (const point of rest) await move(point);
          await mouse("mouseReleased", { clickCount: 1, buttons: 0 });
          this.#button = null;
        });
        return {};
      }
      case "scroll":
        await holding(action.hold, async () => {
          await move(action.at);
          await mouse("mouseWheel", { deltaX: action.dx, deltaY: action.dy });
        });
        return {};
      case "type":
        for (const [index, line] of action.text.split("\n").entries()) {
          if (index > 0) {
            await key("enter", true);
            await key("enter", false);
          }
          if (line) await send("Input.insertText", { text: line });
        }
        return {};
      case "key":
        if (!(Number.isInteger(action.repeat) && action.repeat >= 1 && action.repeat <= 100))
          throw new ActionError("repeat must be 1 to 100");
        for (let i = 0; i < action.repeat; i++) await holding(action.keys, async () => {});
        return {};
      case "hold":
        await holding(action.keys, () => pause(action.seconds));
        return {};
      case "wait":
        await pause(action.seconds);
        return {};
    }
  }

  #modifiers(): number {
    return this.#held.reduce((bits, name) => bits | (MODIFIER[name] ?? 0), 0);
  }

  async #capture(
    step: Step,
    region?: { x: number; y: number; width: number; height: number },
  ): Promise<string> {
    let data = "";
    const capture = async () => {
      const { cssVisualViewport: view } = await this.cdp().send("Page.getLayoutMetrics");
      const area = region ?? { x: 0, y: 0, ...this.sizing.page };
      const scale = region ? this.sizing.zoom(region.width, region.height) : this.sizing.scale;
      ({ data } = await this.cdp().send("Page.captureScreenshot", {
        format: "png",
        optimizeForSpeed: true,
        clip: { ...area, x: area.x + view.pageX, y: area.y + view.pageY, scale },
      }));
    };
    // A click or Enter can still be replacing the page. Looking again is safe.
    const until = performance.now() + 3000;
    // Each attempt asks `step` again, so none can see the page after a takeover.
    let captured: boolean | undefined;
    while (captured === undefined) {
      try {
        captured = await step(capture);
      } catch (error) {
        if (
          !/Not attached to an active page|Target closed/.test(String(error)) ||
          performance.now() > until
        )
          throw error;
        await Bun.sleep(50);
      }
    }
    if (!captured) throw new Interrupted();
    return data;
  }

  /** Lets go of anything still held after an interrupted action. */
  async release(): Promise<void> {
    if (this.#button)
      await this.cdp().send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: -1,
        y: -1,
        button: this.#button,
        buttons: 0,
        clickCount: 0,
      });
    for (const name of this.#held.reverse()) {
      const [value, code, keyCode] = NAMED[name] ?? [name, "", 0];
      await this.cdp().send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: value,
        code,
        windowsVirtualKeyCode: keyCode,
      });
    }
    this.#button = null;
    this.#held = [];
  }
}

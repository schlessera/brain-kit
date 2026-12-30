/** Maps a human viewer's input events onto Chromium's Input domain. */
import type { CDPSession } from "puppeteer-core";

/** Positions are fractions of the frame, so no viewer pixel size leaks in. */
export type HumanInput =
  | { type: "mouse"; phase: "move" | "down" | "up"; x: number; y: number; clicks?: number }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | { type: "touch"; phase: "start" | "move" | "end"; x: number; y: number }
  | {
      type: "key";
      phase: "down" | "up";
      key: string;
      code: string;
      keyCode: number;
      modifiers: number;
    }
  | { type: "text"; text: string }
  | { type: "compose"; text: string; cursor: number };

export class HumanInputDriver {
  #mouseHeld = false;
  #touching = false;
  #keys = new Map<string, Extract<HumanInput, { type: "key" }>>();
  #composing = false;

  constructor(
    private readonly cdp: CDPSession,
    private readonly viewport: { width: number; height: number },
  ) {}

  async apply(input: HumanInput): Promise<void> {
    const point = (p: { x: number; y: number }) => ({
      x: Math.min(1, Math.max(0, p.x)) * this.viewport.width,
      y: Math.min(1, Math.max(0, p.y)) * this.viewport.height,
    });
    switch (input.type) {
      case "mouse": {
        const type = { move: "mouseMoved", down: "mousePressed", up: "mouseReleased" } as const;
        if (input.phase !== "move") this.#mouseHeld = input.phase === "down";
        await this.cdp.send("Input.dispatchMouseEvent", {
          type: type[input.phase],
          ...point(input),
          button: input.phase === "move" && !this.#mouseHeld ? "none" : "left",
          buttons: this.#mouseHeld ? 1 : 0,
          clickCount: input.clicks ?? 1,
        });
        return;
      }
      case "wheel":
        await this.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          ...point(input),
          deltaX: input.dx,
          deltaY: input.dy,
        });
        return;
      case "touch": {
        const type = { start: "touchStart", move: "touchMove", end: "touchEnd" } as const;
        this.#touching = input.phase !== "end";
        await this.cdp.send("Input.dispatchTouchEvent", {
          type: type[input.phase],
          touchPoints: this.#touching ? [point(input)] : [],
        });
        return;
      }
      case "key": {
        if (input.phase === "down") this.#keys.set(input.code, input);
        else this.#keys.delete(input.code);
        const text = input.key === "Enter" ? "\r" : input.key.length === 1 ? input.key : "";
        await this.cdp.send("Input.dispatchKeyEvent", {
          type: input.phase === "up" ? "keyUp" : text ? "keyDown" : "rawKeyDown",
          key: input.key,
          code: input.code,
          windowsVirtualKeyCode: input.keyCode,
          modifiers: input.modifiers,
          ...(input.phase === "down" && text ? { text } : {}),
        });
        return;
      }
      case "compose":
        this.#composing = input.text.length > 0;
        await this.cdp.send("Input.imeSetComposition", {
          text: input.text,
          selectionStart: input.cursor,
          selectionEnd: input.cursor,
        });
        return;
      case "text":
        this.#composing = false;
        await this.cdp.send("Input.insertText", { text: input.text });
    }
  }

  /** Leaves nothing held down or half composed for the next owner. */
  async release(): Promise<void> {
    for (const key of [...this.#keys.values()]) await this.apply({ ...key, phase: "up" });
    if (this.#touching)
      await this.cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    // Released outside the page, so letting go does not complete a click.
    if (this.#mouseHeld)
      await this.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: -1,
        y: -1,
        button: "left",
        buttons: 0,
        clickCount: 0,
      });
    if (this.#composing) await this.apply({ type: "compose", text: "", cursor: 0 });
    this.#mouseHeld = this.#touching = false;
  }
}

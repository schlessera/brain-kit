/// <reference types="@vitest/browser-playwright" />
import type { BrowserCommand } from "vitest/node";

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ViewportIsolationResult {
  leaked: boolean;
  expected: ViewportSize;
  actual: ViewportSize;
}

/** Capture the shared outer browser window size before a test file runs (#5169). */
export const browserIsolationSnapshot: BrowserCommand<[], ViewportSize> = async (ctx) => {
  const size = ctx.page.viewportSize();
  if (!size) throw new Error("Browser viewport is unavailable");
  return { width: size.width, height: size.height };
};

/**
 * Verify that the outer browser window matches its pre-file baseline. If a file
 * left the window resized (e.g. an unrestored `commands.formViewport` call),
 * restore the baseline immediately so subsequent files in the worker are never
 * poisoned, and report the leak so the offending file fails loudly (#5169).
 */
export const browserIsolationCheckViewport: BrowserCommand<
  [ViewportSize],
  ViewportIsolationResult
> = async (ctx, expected) => {
  const actual = ctx.page.viewportSize();
  if (!actual) throw new Error("Browser viewport is unavailable");
  const leaked = actual.width !== expected.width || actual.height !== expected.height;
  if (leaked) {
    await ctx.page.setViewportSize({ width: expected.width, height: expected.height });
  }
  return {
    leaked,
    expected,
    actual: { width: actual.width, height: actual.height },
  };
};

/** Restore a project's configured reduced-motion media emulation after a leak (#5169). */
export const browserIsolationRestoreMotion: BrowserCommand<
  ["reduce" | "no-preference"],
  void
> = async (ctx, reducedMotion) => {
  await ctx.page.emulateMedia({ reducedMotion });
};

/**
 * Move the real mouse to a page corner outside the test frame. The mouse
 * belongs to the page, not the frame, so an earlier file's click leaves it
 * over whatever a later capture draws there, and that control paints its
 * hover state into the screenshot (#5011).
 */
export const parkPointer: BrowserCommand<[]> = async (ctx) => {
  const bounds = await (await ctx.frame()).frameElement().then((element) => element.boundingBox());
  const viewport = ctx.page.viewportSize();
  if (!bounds || !viewport)
    throw new Error("Parking the pointer needs a painted test frame and a page viewport");
  const corners = [
    [viewport.width - 1, viewport.height - 1],
    [0, 0],
    [viewport.width - 1, 0],
    [0, viewport.height - 1],
  ] as const;
  const outside = corners.find(
    ([x, y]) =>
      x < bounds.x || x >= bounds.x + bounds.width || y < bounds.y || y >= bounds.y + bounds.height,
  );
  if (!outside)
    throw new Error(
      "The test frame covers every page corner; there is nowhere outside it to park the pointer",
    );
  await ctx.page.mouse.move(outside[0], outside[1]);
};

declare module "vitest/browser" {
  interface BrowserCommands {
    browserIsolationSnapshot(): Promise<ViewportSize>;
    browserIsolationCheckViewport(expected: ViewportSize): Promise<ViewportIsolationResult>;
    browserIsolationRestoreMotion(reducedMotion: "reduce" | "no-preference"): Promise<void>;
    parkPointer(): Promise<void>;
  }
}

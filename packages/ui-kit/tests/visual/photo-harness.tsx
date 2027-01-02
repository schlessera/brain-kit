/// <reference types="@vitest/browser/matchers" />
/** Shared by the photo capture and photo set specs (#6583). */
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect } from "vitest";
import { commands, page } from "vitest/browser";

import "../../src/styles.css";
import { TOLERANCE, assertFullScale } from "./subjects-harness.js";

/** The sizes the design was drawn at. */
export const SIZES = { "320": [320, 568], "390": [390, 844], land: [844, 390] } as const;
export type SizeName = keyof typeof SIZES;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let before = { width: 0, height: 0 };
let outer: { width: number; height: number } | undefined;
const theme = document.documentElement.dataset.theme;

/** Everything a live region said, in order, by its role. */
export let heard: string[] = [];
let listener: MutationObserver | undefined;
/** The text now in the live regions. A region that is mounted with text can be read out again. */
export const inRegions = (): string[] =>
  [...document.querySelectorAll("[role=status], [role=alert]")]
    .map((region) => region.textContent!)
    .filter(Boolean);

export function installPhotoScene(): void {
  beforeEach(async () => {
    before = { width: innerWidth, height: innerHeight };
    await commands.parkPointer();
    await commands.dictationMotion("reduce");
    heard = [];
    listener = new MutationObserver((records) => {
      for (const record of records) {
        const region = (record.target as Element).closest?.("[role=status], [role=alert]");
        for (const node of record.addedNodes)
          if (region && node.textContent)
            heard.push(`${region.getAttribute("role")}: ${node.textContent}`);
      }
    });
    listener.observe(document.body, { childList: true, subtree: true });
  });
  afterEach(async () => {
    listener?.disconnect();
    if (root) flushSync(() => root!.unmount());
    host?.remove();
    root = undefined;
    host = undefined;
    await commands.dictationMotion("no-preference");
    await page.viewport(before.width, before.height);
    if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
    outer = undefined;
    if (theme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  });
}

export async function atSize(size: SizeName, height: number = SIZES[size][1]): Promise<void> {
  await atWidth(SIZES[size][0], height);
}

export async function atWidth(width: number, height: number): Promise<void> {
  const previous = await commands.formViewport(width, height);
  outer ??= previous;
  await page.viewport(width, height);
}

export function draw(node: ReactNode): void {
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  flushSync(() => root!.render(node));
}

/** Waits on frames, so a case with faked timers does not advance them. */
export async function frame(): Promise<void> {
  await new Promise((resolve) => requestAnimationFrame(resolve));
}
/** React draws within a few frames; what takes this many does not come. */
export async function until(what: string, met: () => boolean): Promise<void> {
  for (let frames = 0; frames < 200 && !met(); frames++) await frame();
  expect(met(), what).toBe(true);
}

export const named = (name: string): HTMLElement => {
  const found = [
    ...document.querySelectorAll<HTMLElement>("button, input, [role=button], [role=radio]"),
  ].filter((el) => (el.getAttribute("aria-label") ?? el.textContent) === name);
  expect(found, `one control named "${name}"`).toHaveLength(1);
  return found[0]!;
};
export const focusedName = (): string | null | undefined => {
  const el = document.activeElement;
  return el === document.body ? "nothing" : (el?.getAttribute("aria-label") ?? el?.textContent);
};

export async function baseline(name: string, element: Element = document.body): Promise<void> {
  await document.fonts.ready;
  await Promise.all([...document.images].map((image) => image.decode()));
  assertFullScale();
  await expect(element).toMatchScreenshot(name, TOLERANCE);
}

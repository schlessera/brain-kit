/// <reference types="@vitest/browser/matchers" />
import { afterAll, beforeAll, expect, test } from "vitest";
import { page, commands } from "vitest/browser";

/** What CSF Next hands back: a composed story that renders and plays itself.
 * `run` takes a partial story context, which is how the `theme` global reaches
 * the preview's theme decorator outside Storybook. */
export interface ComposedStory {
  run: (context?: { globals?: Record<string, unknown> }) => Promise<void>;
}

/**
 * Pixelmatch tolerance derived from the five-run noise floor inside
 * `mcr.microsoft.com/playwright:v1.63.0-noble` (threshold 0.01 = 3.5 YIQ,
 * allowedMismatchedPixelRatio 0.001). See `subjects.visual.tsx`.
 */
export const TOLERANCE = {
  comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
} as const;

export type SubjectMatrixRow = readonly [
  story: unknown,
  name: string,
  width: 320 | 760 | 1280,
  height: number,
];

let fileFrame: { width: number; height: number } | undefined;
let fileOuter: { width: number; height: number } | undefined;
/** Last `(width, height)` applied to both the outer page and iframe in this file. */
let currentViewport: { width: number; height: number } | undefined;

/**
 * Every subject is captured at full painted scale (#5291). Tracks the active
 * `(width, height)` across tests in one file so adjacent subjects sharing a
 * viewport skip redundant `formViewport` + `page.viewport` IPC round-trips,
 * then restores the original outer and iframe sizes once in `afterAll`.
 */
export function installSubjectsViewport(): void {
  beforeAll(async () => {
    fileFrame = { width: innerWidth, height: innerHeight };
    fileOuter = await commands.formViewport(fileFrame.width, fileFrame.height);
    await page.viewport(fileFrame.width, fileFrame.height);
    currentViewport = { width: fileFrame.width, height: fileFrame.height };
  });
  // The outer page goes back first, then the frame: Vitest computes the frame's
  // scale when the frame is sized, against the outer page of that moment.
  afterAll(async () => {
    currentViewport = undefined;
    if (fileOuter) {
      await commands.formViewport(fileOuter.width - 100, fileOuter.height - 120);
      fileOuter = undefined;
    }
    if (fileFrame) {
      await page.viewport(fileFrame.width, fileFrame.height);
      fileFrame = undefined;
    }
  });
}

/** A scaled frame is refused before it can become a baseline. */
export function assertFullScale(): void {
  expect(
    window.frameElement!.getBoundingClientRect().width,
    "the subject is captured at full painted scale",
  ).toBe(innerWidth);
}

export async function ensureViewport(width: number, height: number): Promise<void> {
  if (currentViewport?.width === width && currentViewport?.height === height) return;
  currentViewport = undefined;
  await commands.formViewport(width, height);
  await page.viewport(width, height);
  currentViewport = { width, height };
}

export async function ensureDefaultViewport(): Promise<void> {
  if (!fileFrame) return;
  await ensureViewport(fileFrame.width, fileFrame.height);
}

export async function looksRight(
  story: unknown,
  name: string,
  globals?: Record<string, unknown>,
): Promise<void> {
  await (story as ComposedStory).run(globals ? { globals } : undefined);
  assertFullScale();
  await expect(document.body).toMatchScreenshot(name, TOLERANCE);
}

/**
 * The same story on paper. The preview's theme decorator writes `data-theme`
 * on `<html>` from the `theme` global on EVERY render — so setting the
 * attribute by hand is overwritten the moment the story runs, and the first
 * light baselines came out dark for exactly that reason.
 */
export async function looksRightOnPaper(story: unknown, name: string): Promise<void> {
  await (story as ComposedStory).run({ globals: { theme: "light" } });
  expect(getComputedStyle(document.documentElement).colorScheme).toBe("light");
  expect(document.documentElement.dataset.theme).toBe("light");
  assertFullScale();
  await expect(document.body).toMatchScreenshot(`${name}-light`, TOLERANCE);
}

export async function looksRightInPrint(story: unknown, name: string): Promise<void> {
  await (story as ComposedStory).run();
  expect(document.documentElement.dataset.theme).toBe("print");
  expect(getComputedStyle(document.documentElement).colorScheme).toBe("light");
  expect(
    getComputedStyle(document.documentElement).getPropertyValue("--bk-color-canvas").trim(),
  ).toBe("#ffffff");
  assertFullScale();
  await expect(document.body).toMatchScreenshot(name, TOLERANCE);
}

export async function inViewport(
  width: number,
  height: number,
  body: () => Promise<void>,
): Promise<void> {
  await ensureViewport(width, height);
  await body();
  assertFullScale();
}

/** Like `inViewport`, with the outer window grown to fit, so a tall card is captured at 1:1. */
export async function inTallViewport(
  width: number,
  height: number,
  body: () => Promise<void>,
): Promise<void> {
  await ensureViewport(width, height);
  await body();
  assertFullScale();
}

/** Capture the full form card inside the browser frame, including its Submit row. */
export async function formBaseline(
  story: unknown,
  name: string,
  theme: "dark" | "light",
  desktop = false,
): Promise<void> {
  const width = desktop ? 960 : 320;
  await ensureViewport(width, 2400);
  await (story as ComposedStory).run({ globals: { theme } });
  expect(document.documentElement.dataset.theme).toBe(theme);
  const card = document.querySelector<HTMLElement>(".bk-askform")!;
  expect(card.getBoundingClientRect().bottom).toBeLessThan(window.innerHeight);
  expect(card.getBoundingClientRect().width).toBe(width);
  if (card.dataset.state === "pending")
    expect(card.querySelector("[data-form-submit]")).not.toBeNull();
  console.info(
    `form layout ${name} ${theme}: ${card.getBoundingClientRect().width}×${card.getBoundingClientRect().height} CSS px`,
  );
  assertFullScale();
  await expect(card).toMatchScreenshot(`${name}-${theme}`, TOLERANCE);
}

/** Sort subject rows by `(width, height)` so dark+light pairs share each viewport once. */
export function sortSubjectsByViewport<T extends SubjectMatrixRow>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a[2] - b[2] || a[3] - b[3] || a[1].localeCompare(b[1]));
}

/** Register dark and light matrix subjects grouped by `(width, height)` to minimize resizes. */
export function registerTallSubjects(
  rows: readonly SubjectMatrixRow[],
  extraAssertions?: (width: 320 | 760 | 1280, name: string) => void,
): void {
  for (const [story, name, width, height] of sortSubjectsByViewport(rows)) {
    for (const light of [false, true]) {
      test(`${name}${light ? ", on paper" : ""}`, async () => {
        await inTallViewport(width, height, async () => {
          await (light ? looksRightOnPaper(story, name) : looksRight(story, name));
          expect(
            document.body.getBoundingClientRect().width,
            `${name}: captured at its viewport width`,
          ).toBe(width);
          extraAssertions?.(width, name);
        });
      });
    }
  }
}

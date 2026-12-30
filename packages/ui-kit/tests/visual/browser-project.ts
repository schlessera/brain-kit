/**
 * What every Vitest browser project in this repository shares, whichever
 * package owns its specs: ui-kit's own projects (`packages/ui-kit/vitest.config.ts`)
 * and ui-react's (`packages/ui-react/vitest.config.ts` and its endurance config).
 *
 * Keep this module's imports narrow. Endurance's input closure follows them,
 * and it must not reach Storybook, the locked fonts, ui-server or core
 * (0 unresolved input edges instead of 1,221). What only the suite outside
 * endurance needs is in `browser-suite.ts`.
 */
import path from "node:path";
import { playwright } from "@vitest/browser-playwright";
import { mergeConfig } from "vitest/config";
import { createViteBaseConfig } from "../../vite.config.ts";
import {
  browserIsolationSnapshot,
  browserIsolationCheckViewport,
  browserIsolationRestoreMotion,
  parkPointer,
} from "./browser-isolation-command.ts";
import { chromiumTextArgs } from "./chromium-text-args.ts";

/**
 * Every Chromium browser draws text with grayscale antialiasing (#5291).
 * Otherwise Chromium chooses LCD subpixel or grayscale text per composited
 * layer, so the same glyphs can come out in either mode depending on what the
 * compositor did before a capture. In `browser_determinism`, a second pass of
 * `subjects.visual.tsx` in the same browser drew two phone screens' text with
 * LCD colour fringes where the first pass and the baselines were grayscale:
 * 8,053 pixels apart, at a tolerance of about 240. With LCD text off there is
 * one mode whatever the layer tree does, and every baseline is taken in it.
 * WebKit takes no Chromium flags and keeps the bare provider.
 */
export const chromiumProvider = (options: NonNullable<Parameters<typeof playwright>[0]> = {}) =>
  playwright({
    ...options,
    launchOptions: {
      ...options.launchOptions,
      args: [...chromiumTextArgs, ...(options.launchOptions?.args ?? [])],
    },
  });

/**
 * Chromium plays `file` as its microphone and grants the permission itself
 * (#1016). Audio contexts start without a gesture, as the injected microphone
 * and the tone check need.
 */
export const fakeMicrophoneArgs = (file: string) => [
  "--use-fake-ui-for-media-stream",
  "--use-fake-device-for-media-stream",
  `--use-file-for-fake-audio-capture=${file}`,
  "--autoplay-policy=no-user-gesture-required",
];

/**
 * One inline project rooted at its owning package. The root is explicit
 * because `packages/ui-react/vitest.browser.config.ts` runs both packages'
 * projects in one process. Settings are shared in memory instead of through
 * `extends: true`, which caused Vitest 4 to re-bundle and re-execute the
 * config file once per inline project (#4159).
 */
export const browserProject = (root: string, ...configs: Record<string, unknown>[]) =>
  configs.reduce<Record<string, unknown>>(
    (merged, config) => mergeConfig(merged, config),
    mergeConfig(createViteBaseConfig(), {
      root,
      test: {
        provide: { browserIsolation: "full" as const },
        browser: {
          commands: {
            browserIsolationSnapshot,
            browserIsolationCheckViewport,
            browserIsolationRestoreMotion,
            parkPointer,
          },
          // A screenshot mismatch writes its reference, actual and diff images
          // to `<root>/<attachmentsDir>/<spec dir relative to root>`. A spec
          // outside its project's root climbs out of the attachments
          // directory (packages/ui-kit/ui-react/...), where CI's diagnostic
          // upload never looks. Name the spec directory from packages/ instead,
          // so every mismatch lands under .vitest-attachments (#4969).
          expect: {
            toMatchScreenshot: {
              resolveDiffPath: ({
                arg,
                ext,
                root,
                attachmentsDir,
                browserName,
                platform,
                testFileDirectory,
                testFileName,
              }: {
                arg: string;
                ext: string;
                root: string;
                attachmentsDir: string;
                browserName: string;
                platform: string;
                testFileDirectory: string;
                testFileName: string;
              }) =>
                path.resolve(
                  root,
                  attachmentsDir,
                  path.relative(path.resolve(root, ".."), path.resolve(root, testFileDirectory)),
                  testFileName,
                  `${arg}-${browserName}-${platform}${ext}`,
                ),
            },
          },
        },
      },
    }) as Record<string, unknown>,
  );

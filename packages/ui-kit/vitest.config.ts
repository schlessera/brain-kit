import { consumerParityViewport } from "./tests/visual/consumer-parity-viewport.ts";
import { artifactParityRoute } from "./tests/visual/artifact-parity-route.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";

import { requestLog, startRequestLog } from "./tests/visual/request-log.ts";
import {
  formViewport,
  formConsumerStyles,
  htmlPreviewFixture,
  overlayImageFixture,
  overlayImageRelease,
} from "./tests/visual/form-browser.ts";
import { chromiumProvider, fakeMicrophoneArgs } from "./tests/visual/browser-project.ts";
import { suiteConfig, suiteProjects } from "./tests/visual/browser-suite.ts";
import { fakeMicrophoneFile, keyboardHintsLive } from "./tests/visual/consumer-pointer.ts";

import { dictationThemeStyles, dictationMotion } from "./tests/visual/dictation-motion.ts";
import {
  moduleSettingsScreenshot,
  moduleSettingsImportGate,
} from "./tests/visual/module-settings-browser.ts";
import { dictationPointer } from "./tests/visual/dictation-pointer.ts";
import { focusCapture } from "./tests/visual/focus-browser.ts";
import { statusCapture } from "./tests/visual/status-indicator-browser.ts";
import { buttonPointer, buttonCapture } from "./tests/visual/button-browser.ts";
import {
  ghostMedia,
  ghostPixels,
  ghostMaskPixels,
  ghostTrace,
} from "./tests/visual/ghost-browser.ts";
import { rankTap, rankTouch } from "./tests/visual/rank-pointer.ts";
import { sheetInput } from "./tests/visual/sheet-pointer.ts";
import {
  overlayMouse,
  destinationPaint,
  destinationMotion,
  destinationSafeArea,
  destinationImportGate,
} from "./tests/visual/overlay-pointer.ts";
import {
  rankFooterFonts,
  rankFooterDrag,
  rankFooterCapture,
} from "./tests/visual/rank-footer-browser.ts";
import { canvasEncodingLoad } from "./tests/visual/canvas-encoding-load.ts";
import browserProjects from "./tests/browser-projects.json" with { type: "json" };

const dirname = path.dirname(fileURLToPath(import.meta.url));
const projectManifest = browserProjects.projects;

let cachedFakeMicrophone: string | undefined;
const getFakeMicrophoneFile = () => (cachedFakeMicrophone ??= fakeMicrophoneFile());

const inlineProject = suiteProjects(dirname, {
  setupFiles: [
    "./tests/visual/worker-boundary-setup.ts",
    "./tests/visual/design-font-setup.ts",
    "./tests/visual/browser-isolation-setup.ts",
    "./tests/visual/consumer-chunks-setup.ts",
  ],
});

// Every story becomes a Vitest test — a render smoke test plus its play
// function — running in a real Chromium through Playwright, not happy-dom.
// This is a SEPARATE runner from the repo's `bun test`; the two coexist and
// are run as two commands.
//
// There is deliberately no `.storybook/vitest.setup.ts`: since Storybook 10.3
// the addon applies `setProjectAnnotations` itself, and adding the file back
// makes it skip that and warn. The published docs snippets are stale on this.
//
// Two story projects, one per theme — D9's matrix. `initialGlobals` pins the
// addon-themes `theme` global for every story the project runs, so the light
// project renders all 540-odd stories on paper with the same play functions
// and the same a11y gate at `'error'`. That is the light theme's contrast
// proof: axe on every rendered story, not a table of numbers.
const storyProject = (name: string, theme: string) =>
  inlineProject({
    plugins: [
      storybookTest({
        configDir: path.join(dirname, ".storybook"),
        storybookScript: "bun run storybook --no-open",
        storybookUrl: process.env.SB_URL,
        initialGlobals: { theme },
      }),
    ],
    test: {
      name,
      provide: { storyTheme: theme, browserIsolation: "stories" as const },
      setupFiles: [
        "./tests/visual/story-theme-setup.ts",
        "./tests/visual/story-isolation-setup.ts",
      ],
      browser: {
        enabled: true,
        commands: { consumerParityViewport, artifactParityRoute },
        provider: chromiumProvider({}),
        headless: true,
        instances: [{ browser: "chromium" as const }],
      },
    },
  });

// Chromium's pointer settings are bit fields: coarse=2, fine=4. Keep each
// input scene in its own browser; the tests assert the actual media queries
// before measuring CSS or dispatching native touch input (no matchMedia mock).
// The rail, the overlay discs and the working-session strip (#949) share these
// scenes. The strip's pixel baselines are taken in `rail-mixed` only, so one
// image covers each case.
const railProject = (mode: "fine" | "coarse" | "mixed") =>
  inlineProject({
    test: {
      name: `rail-${mode}`,
      // The app's own rail and palette (#946), phone navigation (#947) and
      // pressing the current destination (#1078) and the working sessions
      // (#950) and the #929 reach proof (#953) run here too, for the real
      // pointer; they need the consumer stylesheet. Button's hover text
      // contrast (#974) and the palette's reason rows (#1106) are measured
      // under all three pointers as well, and so is FilterRow's default reach
      // (#4086).
      include: projectManifest[`rail-${mode}`].include,
      provide: {
        railPointer: mode,
        keyboardHintsLive: false,
        expectedReducedMotion: "reduce" as const,
      },
      browser: {
        enabled: true,
        commands: {
          sheetInput,
          rankTouch,
          rankTap,
          formViewport,
          formConsumerStyles,
          htmlPreviewFixture,
          overlayImageFixture,
          overlayImageRelease,
          buttonPointer,
          focusCapture,
          overlayMouse,
          destinationPaint,
          destinationMotion,
          destinationSafeArea,
          destinationImportGate,
          dictationMotion,
        },
        provider: chromiumProvider({
          launchOptions: {
            args: [
              ...fakeMicrophoneArgs(getFakeMicrophoneFile()),
              `--blink-settings=availablePointerTypes=${mode === "mixed" ? 6 : mode === "coarse" ? 2 : 4},primaryPointerType=${mode === "coarse" ? 2 : 4}`,
            ],
          },
          contextOptions: { reducedMotion: "reduce" },
        }),
        headless: true,
        instances: [{ browser: "chromium" as const }],
      },
    },
  });

export default suiteConfig([
  storyProject("storybook", "dark"),
  storyProject("storybook-light", "light"),
  railProject("fine"),
  railProject("coarse"),
  railProject("mixed"),
  inlineProject({
    test: {
      name: "visual",
      // `.visual.tsx`, deliberately NOT `.test.tsx`: the repo's `bun run test`
      // globs `packages/**` for `*.test.ts(x)` and would claim these, then
      // fail on the first story import because bun's runner has no Vite and
      // cannot resolve `#.storybook/preview`. Two runners, two extensions.
      include: projectManifest.visual.include,
      exclude: projectManifest.visual.exclude,
      browser: {
        enabled: true,
        // The link card's no-request proof reads the network from
        // Playwright (`tests/visual/request-log.ts`).
        commands: {
          sheetInput,
          startRequestLog,
          requestLog,
          rankTouch,
          statusCapture,
          rankFooterFonts,
          rankFooterDrag,
          rankFooterCapture,
          formViewport,
          formConsumerStyles,
          buttonPointer,
          buttonCapture,
          focusCapture,
          ghostMedia,
          ghostPixels,
          ghostMaskPixels,
          ghostTrace,
          canvasEncodingLoad,
          dictationMotion,
        },
        // Chromium's own web-test mode retains native encoding without
        // waiting for idle periods that can exceed a functional poll (#940).
        provider: chromiumProvider({
          launchOptions: { args: ["--enable-blink-features=NoIdleEncodingForWebTests"] },
        }),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  }),
  inlineProject({
    test: {
      // Chromium's touch-emulation disable does not restore a fine
      // pointer. Keep this complete consumer fixture in its own provider
      // lifetime, even when files in another project reuse their page.
      name: "dictation",
      include: projectManifest.dictation.include,
      browser: {
        enabled: true,
        commands: {
          sheetInput,
          formViewport,
          formConsumerStyles,
          dictationPointer,
          dictationThemeStyles,
          dictationMotion,
          rankTouch,
        },
        provider: chromiumProvider({}),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  }),
  inlineProject({
    test: {
      // A failure screenshot in another file changes Chromium's used
      // monospace fallback even after that file restores its DOM/viewport.
      // Keep incumbent subject pixels in a separate browser process (#879).
      // All split subject files share `__screenshots__/subjects.visual.tsx/`
      // so existing curated baselines stay in place without churn.
      name: "subjects",
      include: projectManifest.subjects.include,
      browser: {
        enabled: true,
        // Three subject files share this browser; a failure screenshot in
        // one must not move the others' pixels (#879).
        screenshotFailures: false,
        commands: { formViewport },
        expect: {
          toMatchScreenshot: {
            resolveScreenshotPath: ({
              arg,
              ext,
              root,
              testFileDirectory,
              browserName,
              platform,
            }: {
              arg: string;
              ext: string;
              root: string;
              testFileDirectory: string;
              browserName: string;
              platform: string;
            }) =>
              path.resolve(
                root,
                testFileDirectory,
                "__screenshots__",
                "subjects.visual.tsx",
                `${arg}-${browserName}-${platform}${ext}`,
              ),
          },
        },
        provider: chromiumProvider({}),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  }),
  inlineProject({
    test: {
      // Consumer styles, viewport changes and font fallback must not
      // share the kit baseline project's browser process.
      name: "module-settings",
      include: projectManifest["module-settings"].include,
      browser: {
        enabled: true,
        commands: {
          formViewport,
          formConsumerStyles,
          moduleSettingsScreenshot,
          moduleSettingsImportGate,
        },
        provider: chromiumProvider({}),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  }),
  inlineProject({
    test: {
      name: "rank-footer-touch",
      include: projectManifest["rank-footer-touch"].include,
      browser: {
        enabled: true,
        commands: { rankTouch, rankFooterFonts, rankFooterDrag, rankFooterCapture },
        provider: chromiumProvider({ contextOptions: { hasTouch: true } }),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  }),
  inlineProject({
    test: {
      name: "keyboard-hints-live",
      include: projectManifest["keyboard-hints-live"].include,
      provide: {
        railPointer: "fine",
        keyboardHintsLive: true,
        expectedReducedMotion: "reduce" as const,
      },
      browser: {
        enabled: true,
        commands: { keyboardHintsLive },
        provider: chromiumProvider({ contextOptions: { reducedMotion: "reduce" } }),
        headless: true,
        instances: [{ browser: "chromium" }],
      },
    },
  }),
]);

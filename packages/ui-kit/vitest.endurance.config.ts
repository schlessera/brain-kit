/**
 * Minimal Vitest config dedicated to `ui-react-endurance`.
 *
 * Kept separate from `vitest.config.ts` so endurance's input closure never
 * pulls in Storybook, design-font captures, `ui-server`, or `core` commands
 * (0 unresolved input edges instead of 1,221).
 */
import { playwright } from "@vitest/browser-playwright";
import { defineConfig, mergeConfig } from "vitest/config";
import { recordingProof } from "../ui-react/tests/browser/offline/recording-proof.ts";
import { fakeMicrophoneFile } from "../ui-react/tests/browser/offline/fake-microphone-file.ts";
import {
  browserIsolationSnapshot,
  browserIsolationCheckViewport,
  browserIsolationRestoreMotion,
  parkPointer,
} from "./tests/visual/browser-isolation-command.ts";
import { chromiumTextArgs } from "./tests/visual/chromium-text-args.ts";
import { createViteBaseConfig } from "./vite.config.ts";

const fakeMic = fakeMicrophoneFile();

const enduranceProject = mergeConfig(createViteBaseConfig(), {
  test: {
    name: "ui-react-endurance",
    provide: {
      proofWorkerMode: "fresh-worker-runtime-v1",
      browserIsolation: "full" as const,
      expectedReducedMotion: "reduce" as const,
      enduranceFull: process.env.BRAIN_ENDURANCE_FULL === "1",
    },
    setupFiles: [
      "./tests/visual/worker-boundary-setup.ts",
      "./tests/visual/browser-isolation-setup.ts",
    ],
    include: ["../ui-react/tests/browser/**/*.endurance.tsx"],
    browser: {
      enabled: true,
      screenshotFailures: false,
      commands: {
        recordingProof,
        browserIsolationSnapshot,
        browserIsolationCheckViewport,
        browserIsolationRestoreMotion,
        parkPointer,
      },
      provider: playwright({
        launchOptions: {
          args: [
            ...chromiumTextArgs,
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${fakeMic}`,
            "--autoplay-policy=no-user-gesture-required",
          ],
        },
        contextOptions: { reducedMotion: "reduce" },
      }),
      headless: true,
      instances: [{ browser: "chromium" as const }],
    },
  },
});

export default defineConfig({
  test: {
    projects: [enduranceProject],
  },
});

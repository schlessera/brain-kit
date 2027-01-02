/**
 * ui-react's browser projects: the consumer layout and offline suites and the
 * diagram suites in Chromium and WebKit. Endurance has its own config
 * (`vitest.endurance.config.ts`). `scripts/visual.mjs` runs these together with
 * ui-kit's projects through `packages/ui-react/vitest.browser.config.ts`.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { playwright } from "@vitest/browser-playwright";

import { chromiumProvider } from "../ui-kit/tests/visual/browser-project.ts";
import { suiteConfig, suiteProjects } from "../ui-kit/tests/visual/browser-suite.ts";
import { buttonCapture } from "../ui-kit/tests/visual/button-browser.ts";
import { dictationMotion } from "../ui-kit/tests/visual/dictation-motion.ts";
import { focusCapture } from "../ui-kit/tests/visual/focus-browser.ts";
import {
  codeHighlightFailure,
  codeHighlightFailureCount,
  formConsumerStyles,
  formViewport,
  overlayImageFixture,
  overlayImageRelease,
} from "../ui-kit/tests/visual/form-browser.ts";
import { grantMicrophone } from "../ui-kit/tests/visual/microphone-permission.ts";
import {
  destinationMotion,
  destinationPaint,
  destinationSafeArea,
  overlayMouse,
} from "../ui-kit/tests/visual/overlay-pointer.ts";
import { rankFooterFonts } from "../ui-kit/tests/visual/rank-footer-browser.ts";
import { rankTap, rankTouch } from "../ui-kit/tests/visual/rank-pointer.ts";
import { requestLog, startRequestLog } from "../ui-kit/tests/visual/request-log.ts";
import { sheetInput } from "../ui-kit/tests/visual/sheet-pointer.ts";
import browserProjects from "./tests/browser-projects.json" with { type: "json" };
import { clientTurnServer } from "./tests/browser/client-turn-server-command.ts";
import { consumerProject } from "./tests/browser/consumer-project.ts";
import { conversationServer } from "./tests/browser/conversation-server-command.ts";
import {
  diagramArtifact,
  diagramFontStyles,
  diagramRasterComparison,
  diagramRepaintParity,
  fullRasterChromiumArgs,
} from "./tests/browser/diagram-export-command.ts";
import { diagramCapture, diagramFixture } from "./tests/browser/diagram-proof-command.ts";
import { dispatchActions } from "./tests/browser/dispatch-actions-command.ts";
import { historyFrames } from "./tests/browser/history-frames-command.ts";
import {
  hygieneContextLifecycle,
  hygieneLifecycle,
  hygieneLifecycleCleanup,
} from "./tests/browser/hygiene-lifecycle-command.ts";
import { hygieneLifecycleFailures } from "./tests/browser/hygiene-lifecycle-failures.ts";
import { hygieneLoop } from "./tests/browser/hygiene-loop-command.ts";
import { hygieneServer } from "./tests/browser/hygiene-server-command.ts";
import {
  mermaidMedia,
  mermaidOutput,
  mermaidScreenComparison,
} from "./tests/browser/mermaid-proof-command.ts";
import { coldCapture } from "./tests/browser/offline/cold-capture/commands.ts";
import { offlineScene } from "./tests/browser/offline/scene-commands.ts";
import { transcriptionHttp } from "./tests/browser/offline/transcription-http.ts";
import { photoHost, photoRequests } from "./tests/browser/photo-host-command.ts";
import { policyServer } from "./tests/browser/policy-server-command.ts";
import { safetyGapChats } from "./tests/browser/safety-gap-command.ts";
import { safetyServer } from "./tests/browser/safety-server-command.ts";
import { shareReview } from "./tests/browser/share-review/commands.ts";
import { storageServer } from "./tests/browser/storage-server-command.ts";

const manifest = browserProjects.projects;

const project = suiteProjects(path.dirname(fileURLToPath(import.meta.url)), {
  setupFiles: [
    "../ui-kit/tests/visual/worker-boundary-setup.ts",
    "../ui-kit/tests/visual/design-font-setup.ts",
    "../ui-kit/tests/visual/browser-isolation-setup.ts",
    "./tests/browser/deferred-chunk-setup.ts",
  ],
});

// The same diagram specs in both engines.
const diagramsProject = (browser: "chromium" | "webkit") =>
  project({
    test: {
      name: `diagrams-${browser}`,
      provide: { expectedReducedMotion: "reduce" as const },
      include: manifest[`diagrams-${browser}`].include,
      browser: {
        enabled: true,
        screenshotFailures: false,
        commands: {
          diagramRasterComparison,
          diagramRepaintParity,
          diagramFontStyles,
          diagramArtifact,
          mermaidScreenComparison,
          diagramCapture,
          diagramFixture,
          overlayMouse,
          mermaidMedia,
          mermaidOutput,
          formConsumerStyles,
          formViewport,
        },
        provider:
          browser === "chromium"
            ? chromiumProvider({
                contextOptions: { reducedMotion: "reduce" },
                launchOptions: { args: fullRasterChromiumArgs },
              })
            : playwright({ contextOptions: { reducedMotion: "reduce" } }),
        headless: true,
        instances: [{ browser }],
      },
    },
  });

// Two complementary layout projects so each layout shard runs two Chromium
// contexts concurrently while preserving `--browser.fileParallelism=false`
// (capping per-runner concurrency deterministically at 2). They hold the
// measurements of the real consumer, kept out of Bun's test glob, and the
// offline fault harness's self-tests (#1016).
const layoutProject = (name: "ui-react-layout-a" | "ui-react-layout-b") =>
  consumerProject(project, {
    name,
    include: manifest[name].include,
    exclude: manifest[name].exclude,
    commands: {
      clientTurnServer,
      safetyServer,
      rankTap,
      rankTouch,
      conversationServer,
      mermaidMedia,
      mermaidOutput,
      mermaidScreenComparison,
      buttonCapture,
      overlayMouse,
      dictationMotion,
      policyServer,
      historyFrames,
      storageServer,
      photoHost,
      photoRequests,
      hygieneLoop,
      hygieneServer,
      hygieneLifecycle,
      hygieneContextLifecycle,
      hygieneLifecycleCleanup,
      hygieneLifecycleFailures,
      dispatchActions,
      safetyGapChats,
      sheetInput,
      focusCapture,
      formViewport,
      formConsumerStyles,
      overlayImageFixture,
      overlayImageRelease,
      destinationSafeArea,
      destinationMotion,
      destinationPaint,
      rankFooterFonts,
      codeHighlightFailure,
      codeHighlightFailureCount,
      offlineScene,
      coldCapture,
      shareReview,
      transcriptionHttp,
      startRequestLog,
      requestLog,
      grantMicrophone,
    },
  });

export default suiteConfig([
  diagramsProject("chromium"),
  diagramsProject("webkit"),
  layoutProject("ui-react-layout-a"),
  layoutProject("ui-react-layout-b"),
]);

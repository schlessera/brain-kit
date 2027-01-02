/**
 * The setup every browser project outside endurance adds to `browser-project.ts`:
 * the locked design fonts, the shared-worker mode and the measured scheduling.
 */
import { defineConfig, mergeConfig } from "vitest/config";
import { MeasuredBrowserSequencer } from "../../../../scripts/browser-sequencer.ts";
import viteConfig from "../../vite.config.ts";
import { browserProject } from "./browser-project.ts";
import { designFontUsage } from "./design-font-browser.ts";
import { rankFooterFonts } from "./rank-footer-browser.ts";

// The story addon inserts preview-head.html into its runner HTML. Its
// network font links would compete with the shared locked offline faces.
const lockedPreviewFonts = () => ({
  name: "locked-preview-fonts",
  transformIndexHtml: {
    order: "post" as const,
    handler: (html: string) =>
      html.replace(
        /<link\b[^>]*href="https:\/\/fonts\.(?:googleapis|gstatic)\.com(?:\/[^\"]*)?"[^>]*>/g,
        "",
      ),
  },
});

const sequence = { sequencer: MeasuredBrowserSequencer };

/**
 * A suite's project constructor. Each config names its `setupFiles` as string
 * literals relative to its own package: Vitest loads them by path, and
 * `configSetupFiles` (scripts/browser-input-closure.ts) reads them there.
 */
export const suiteProjects =
  (root: string, setup: { setupFiles: string[] }) => (config: Record<string, unknown>) =>
    browserProject(
      root,
      {
        plugins: [lockedPreviewFonts()],
        test: {
          sequence,
          provide: {
            proofWorkerMode: "selected-zero-v1",
            expectedReducedMotion: "no-preference" as const,
          },
          ...setup,
          browser: { commands: { designFonts: rankFooterFonts, designFontUsage } },
        },
      },
      config,
    );

/** A runnable config over inline projects. The sequencer is a run-wide setting, read from here. */
export const suiteConfig = (projects: Record<string, unknown>[]) =>
  mergeConfig(
    viteConfig,
    defineConfig({ plugins: [lockedPreviewFonts()], test: { sequence, projects } }),
  );

/**
 * Minimal Vitest config dedicated to `ui-react-endurance`.
 *
 * Kept separate from `vitest.config.ts` so endurance's input closure never
 * pulls in Storybook, design-font captures, `ui-server`, or `core` commands
 * (0 unresolved input edges instead of 1,221).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { browserProject } from "../ui-kit/tests/visual/browser-project.ts";
import { consumerProject } from "./tests/browser/consumer-project.ts";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    projects: [
      consumerProject(
        (config) =>
          browserProject(
            root,
            {
              test: {
                setupFiles: [
                  "../ui-kit/tests/visual/worker-boundary-setup.ts",
                  "../ui-kit/tests/visual/browser-isolation-setup.ts",
                ],
              },
            },
            config,
          ),
        {
          name: "ui-react-endurance",
          include: ["tests/browser/**/*.endurance.tsx"],
          provide: {
            enduranceFull: process.env.BRAIN_ENDURANCE_FULL === "1",
          },
        },
      ),
    ],
  },
});

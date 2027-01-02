/**
 * The one constructor of ui-react's layout, offline and endurance projects.
 * The layout config and the separate endurance config both call it. Keep its
 * imports narrow for endurance's input closure
 * (`packages/ui-kit/tests/visual/browser-project.ts`).
 */
import {
  chromiumProvider,
  fakeMicrophoneArgs,
} from "../../../ui-kit/tests/visual/browser-project.ts";
import { fakeMicrophoneFile } from "./offline/fake-microphone-file.ts";
import { recordingProof } from "./offline/recording-proof.ts";

type ProjectConfig = Record<string, unknown>;

export const consumerProject = (
  project: (config: ProjectConfig) => ProjectConfig,
  {
    provide,
    commands,
    ...test
  }: {
    name: string;
    include: string[];
    exclude?: string[];
    provide?: Record<string, unknown>;
    commands?: Record<string, unknown>;
  },
) =>
  project({
    test: {
      ...test,
      provide: {
        proofWorkerMode: "fresh-worker-runtime-v1",
        expectedReducedMotion: "reduce" as const,
        ...provide,
      },
      browser: {
        enabled: true,
        screenshotFailures: false,
        commands: { recordingProof, ...commands },
        // The fake microphone plays the generated 10-second fixture (#1016).
        // Chromium reads the file at launch, so it is written when the config
        // that calls this loads.
        provider: chromiumProvider({
          launchOptions: { args: fakeMicrophoneArgs(fakeMicrophoneFile()) },
          contextOptions: { reducedMotion: "reduce" },
        }),
        headless: true,
        instances: [{ browser: "chromium" as const }],
      },
    },
  });

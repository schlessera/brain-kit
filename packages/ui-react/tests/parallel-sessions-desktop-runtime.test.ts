import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import { parallelSessionsProof } from "./parallel-sessions-proof";

// The parallel-sessions proof (#953) on the 1279 desktop run, and the 320
// phone's staged-track leave cells (#1150). Its cells live in
// parallel-sessions-proof.ts, which runs as three test files, one per mounted
// run (#5808).
parallelSessionsProof("desktop", (repo) =>
  runtimePackageBuild(
    repo,
    ["ui-react", "ui-server", "core"],
    runtimeHookPhases("parallel-sessions-desktop-runtime.test.ts"),
  ),
);

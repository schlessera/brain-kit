import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import { parallelSessionsProof } from "./parallel-sessions-proof";

// The parallel-sessions proof (#953) on the 390 phone run, and the
// connectivity control's own cell. Its cells live in parallel-sessions-proof.ts,
// which runs as three test files, one per mounted run (#5808).
parallelSessionsProof("phone", (repo) =>
  runtimePackageBuild(
    repo,
    ["ui-react", "ui-server", "core"],
    runtimeHookPhases("parallel-sessions-phone-runtime.test.ts"),
  ),
);

/**
 * Resolves one worker's sandbox before its launch. It runs the scratch check,
 * which starts a maintenance worker through the launcher, so it sits above
 * both and the launcher takes only its result (#2530).
 */
import { realpathSync } from "node:fs";
import {
  diagnosticInterval,
  WORKER_AREAS,
  type MaintenanceHost,
  type WorkerArea,
  type WorkerAreaName,
  type WorkerHome,
  type WorkerSandbox,
} from "@schlessera/brain-ui-sdk/internal";
import { WorkerHostError } from "./worker-launcher.js";
import { resolveWorkspacesMount } from "./worker-mount-scan.js";
import { privateStateRefusalOf } from "./worker-private-state.js";
import { resolveWorkerProtection } from "./worker-protection.js";
import { resolveScratchMountSteps } from "./worker-scratch-mount.js";
import {
  runWorkerStepsAsync,
  runWorkerStepsSync,
  workerStep,
  type WorkerSteps,
} from "./worker-steps.js";

export interface PrepareWorkerSandboxOptions {
  /** @internal Host-only admission diagnostic. */
  timing?: (name: string) => () => void;
  profile?: "governed" | "strict";
  protectedPaths?: readonly string[];
  /** Literal existing provider folder roots to retain read-write, with every ancestor. */
  folderPaths?: readonly string[];
  appearedPaths?: readonly string[];
  readPaths?: readonly string[];
  maskPaths?: readonly string[];
  maintenance?: MaintenanceHost;
  restricted?: boolean;
  /** Which writable areas this worker gets. Default: all of them. */
  areas?: readonly WorkerAreaName[];
  /** Opt in to writable workspace mounts and their alias scan. Default: inspection only. */
  codeChanges?: boolean;
  /** Preserve separately qualified historical wording for toolless/read-only handoffs. */
  legacyWorkspaceNote?: boolean;
}

/**
 * Resolves this worker's writable areas and home once. The backends pass the
 * result to the launcher and render the agent's note from the same object. A
 * restricted (autonomous) turn gets none of them: its envelope is unchanged.
 */
export function prepareWorkerSandbox(
  brainPath: string,
  options: PrepareWorkerSandboxOptions = {},
): WorkerSandbox {
  return runWorkerStepsSync(prepareWorkerSandboxSteps(brainPath, options));
}

/**
 * The same sandbox, awaiting the scratch check's git worker instead of
 * blocking the event loop while a loaded host starts it (#2416).
 */
export function prepareWorkerSandboxAsync(
  brainPath: string,
  options: PrepareWorkerSandboxOptions = {},
): Promise<WorkerSandbox> {
  return runWorkerStepsAsync(prepareWorkerSandboxSteps(brainPath, options));
}

function* prepareWorkerSandboxSteps(
  brainPath: string,
  options: PrepareWorkerSandboxOptions,
): WorkerSteps<WorkerSandbox> {
  let brain: string;
  try {
    brain = realpathSync(brainPath);
  } catch {
    // Nothing to bind; the launch itself refuses a missing brain.
    const reason = "the brain directory does not exist";
    return {
      brain: brainPath,
      restricted: Boolean(options.restricted),
      scratchAliasesRemoved: [],
      areas: options.restricted
        ? []
        : (options.areas ?? (Object.keys(WORKER_AREAS) as WorkerAreaName[])).map((name) => ({
            name,
            rel: WORKER_AREAS[name],
            mount: { writable: false, reason, missing: true },
          })),
      ...(options.restricted ? {} : { home: { mode: "xdg" } }),
    };
  }
  if (options.restricted) return { brain, restricted: true, areas: [], scratchAliasesRemoved: [] };
  // Freeze the existing-directory qualification before protection can prepare parents.
  let workspaceMount: ReturnType<typeof resolveWorkspacesMount>;
  const step = (name: string) => diagnosticInterval(() => options.timing?.(name));
  const workspacesChecked = step("sandbox_workspaces");
  try {
    workspaceMount = resolveWorkspacesMount(brain);
  } catch (error) {
    workspaceMount = {
      writable: false,
      reason: `workspaces/ could not be checked (${(error as Error).message})`,
    };
  }
  workspacesChecked?.();
  let preparedScratch:
    | Awaited<ReturnType<typeof import("./worker-scratch-mount.js").resolveScratchMount>>
    | undefined;
  const wantsScratch = options.areas?.includes("scratch") ?? true;
  if (wantsScratch) {
    const end = step("sandbox_scratch");
    try {
      preparedScratch = yield* resolveScratchMountSteps(brain, options.maintenance);
    } catch (error) {
      // A launch refused for private state is the scratch check's verdict, not a read-only scratch (F40).
      if (privateStateRefusalOf(error)) throw error;
      preparedScratch = {
        mount: {
          writable: false,
          reason: `.brain/scratch/ could not be checked (${(error as Error).message})`,
        },
        removed: [],
      };
    }
    end?.();
  }
  // Qualification never creates its own prerequisite. Scratch cleanup precedes
  // the original writer alias scan, as before inspection became the default.
  let codeWorkspacesChecked = false;
  if (
    options.codeChanges &&
    !workspaceMount.writable &&
    workspaceMount.readOnlyPath &&
    (options.areas?.includes("workspaces") ?? true)
  ) {
    const end = step("sandbox_code_workspaces");
    workspaceMount = resolveWorkspacesMount(brain, undefined, true);
    codeWorkspacesChecked = true;
    end?.();
  }
  let legacyWorkspaces: typeof workspaceMount | undefined;
  if (options.legacyWorkspaceNote) {
    const end = step("sandbox_legacy_workspaces");
    // When codeChanges already ran the writable workspace qualification, or
    // when workspaces/ failed before codeChanges (missing, symlink, or mount),
    // the historical check produces the exact same mount without a child spawn.
    if (codeWorkspacesChecked || (!workspaceMount.writable && !workspaceMount.readOnlyPath)) {
      legacyWorkspaces = workspaceMount;
    } else {
      legacyWorkspaces = yield* workerStep(
        () => resolveWorkspacesMount(brain, undefined, true),
        async () => {
          const module = Bun.resolveSync("./worker-mount-scan", import.meta.dir);
          const program = `import {resolveWorkspacesMount} from ${JSON.stringify(module)}; console.log(JSON.stringify(resolveWorkspacesMount(process.argv[1],undefined,true)));`;
          const process = Bun.spawn(
            [globalThis.process.execPath, "--no-env-file", "--eval", program, brain],
            { cwd: "/", env: {}, stdout: "pipe", stderr: "pipe" },
          );
          const [output, error, exit] = await Promise.all([
            new Response(process.stdout).text(),
            new Response(process.stderr).text(),
            process.exited,
          ]);
          if (exit !== 0)
            throw new WorkerHostError(`Historical workspace qualification failed: ${error}`);
          return JSON.parse(output) as typeof workspaceMount;
        },
      );
    }
    end?.();
  }
  const protectedMounts = options.profile === "governed" ? step("sandbox_protection") : undefined;
  const resolved =
    options.profile === "governed"
      ? resolveWorkerProtection(brain, {
          paths: options.protectedPaths,
          appeared: options.appearedPaths,
          folderPaths: options.folderPaths,
          readOnlyRoots: workspaceMount.writable ? [] : ["workspaces"],
        })
      : undefined;
  protectedMounts?.();
  const areas: WorkerArea[] = [];
  let removed: string[] = [];
  const requestedAreas = options.areas ?? (Object.keys(WORKER_AREAS) as WorkerAreaName[]);
  // A governed brain stays writable elsewhere even with an empty writable-area
  // list. Always seal its workspace root unless that area was explicitly requested.
  const areaNames =
    options.profile === "governed" && !requestedAreas.includes("workspaces")
      ? [...requestedAreas, "workspaces" as const]
      : requestedAreas;
  for (const name of areaNames) {
    if (name === "scratch") {
      const scratch = preparedScratch!;
      removed = scratch.removed;
      areas.push({ name, rel: WORKER_AREAS[name], mount: scratch.mount });
    } else areas.push({ name, rel: WORKER_AREAS[name], mount: workspaceMount });
  }
  // No per-turn home overlay: bubblewrap resolves an overlay's upper
  // directory on the host, where no size-limited mount can hold it (#1703).
  const home: WorkerHome = { mode: "xdg" };
  const workspace = areas.find((area) => area.name === "workspaces");
  // An unqualified root cannot be restored over a writable brain. Keep the
  // entire immutable view when a symlink or mount topology prevents sealing it.
  const workspaceFallback =
    options.profile === "governed" &&
    workspace &&
    !workspace.mount.writable &&
    !workspace.mount.missing &&
    !workspace.mount.readOnlyPath
      ? workspace.mount.reason
      : undefined;
  return {
    brain,
    restricted: false,
    codeChanges: options.codeChanges === true,
    areas,
    scratchAliasesRemoved: removed,
    ...(legacyWorkspaces ? { noteFacts: { legacyWorkspaces } } : {}),
    ...(options.folderPaths?.length
      ? { retainedFolders: Object.freeze([...options.folderPaths]) }
      : {}),
    ...(options.profile
      ? {
          profile: resolved?.reason || workspaceFallback ? ("strict" as const) : options.profile,
          ...(resolved ? { protection: resolved.protection } : {}),
          ...(resolved?.reason || workspaceFallback
            ? { fallbackReason: resolved?.reason ?? workspaceFallback }
            : {}),
          readPaths: options.readPaths,
          maskPaths: options.maskPaths,
        }
      : {}),
    // Profile workers never restore the host home over its mask.
    home,
  };
}

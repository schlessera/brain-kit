/** Required offline reference-pool proof on owned Btrfs loop volumes (#2428); missing prerequisites fail. */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { NATIVE_PROOF_IMAGE } from "./prove-native-host.js";
import { repoArtifactMask } from "./native-proof/repo-artifact-mask.js";
import { gitResult } from "./lib/git.js";

export type ReferencePoolShard = "all" | "core" | "extended";

export const REFERENCE_POOL_SHARDS: readonly {
  shard: Exclude<ReferencePoolShard, "all">;
  loopMinors: readonly [number, number];
}[] = [
  { shard: "core", loopMinors: [2428, 2429] },
  { shard: "extended", loopMinors: [2430, 2431] },
];

/** `integrated` runs the app-level proof of #2751 on the same owned volumes, for the named backends. */
export function referencePoolDockerArgs(
  root: string,
  artifact: string,
  apparmor: boolean,
  bun: string,
  integrated?: { backends: string[] },
  candidate?: string,
  options?: {
    loopMinors?: readonly [number, number];
    shard?: ReferencePoolShard;
    containerName?: string;
  },
): string[] {
  const [storeMinor, poolMinor] = options?.loopMinors ?? [2428, 2429];
  if (
    storeMinor === poolMinor ||
    !Number.isSafeInteger(storeMinor) ||
    !Number.isSafeInteger(poolMinor) ||
    storeMinor < 2428 ||
    storeMinor > 2499 ||
    poolMinor < 2428 ||
    poolMinor > 2499
  ) {
    throw Error(`Invalid reference pool loop minors: ${storeMinor}, ${poolMinor}`);
  }
  const shard = options?.shard;
  return [
    "docker",
    "run",
    ...(options?.containerName ? ["--name", options.containerName] : []),
    "--rm",
    "--pull=never",
    "--network=none",
    "--cap-drop=ALL",
    // The efficiency report (#3513) names the exact candidate it measured.
    ...(candidate ? [`--env=BRAIN_PROOF_CANDIDATE=${candidate}`] : []),
    ...(integrated
      ? [`--env=BRAIN_REFERENCE_INTEGRATION_BACKENDS=${integrated.backends.join(",")}`]
      : []),
    ...(storeMinor !== 2428 ? [`--env=BRAIN_REFERENCE_POOL_STORE_MINOR=${storeMinor}`] : []),
    ...(poolMinor !== 2429 ? [`--env=BRAIN_REFERENCE_POOL_POOL_MINOR=${poolMinor}`] : []),
    ...(shard && shard !== "all" ? [`--env=BRAIN_REFERENCE_POOL_SHARD=${shard}`] : []),
    // SETUID/SETGID/SETFCAP (root maps uid 0) and unconfined system paths let the real transport workers (#2429) map their
    // user namespace and mount their own /proc, as in the native host proof.
    ...[
      "SYS_ADMIN",
      "MKNOD",
      "DAC_OVERRIDE",
      "FOWNER",
      "CHOWN",
      "KILL",
      "SETUID",
      "SETGID",
      "SETFCAP",
    ].map((value) => `--cap-add=${value}`),
    "--security-opt=no-new-privileges",
    `--security-opt=seccomp=${join(root, "scripts/native-proof/seccomp.json")}`,
    ...(apparmor ? ["--security-opt=apparmor=brain-kit-native-proof"] : []),
    "--security-opt=systempaths=unconfined",
    "--device=/dev/loop-control",
    `--device-cgroup-rule=b 7:${storeMinor} rwm`,
    `--device-cgroup-rule=b 7:${poolMinor} rwm`,
    "--mount",
    `type=bind,source=${dirname(artifact)},target=/proof-runs`,
    "--mount",
    `type=bind,source=${bun},target=/usr/local/bin/bun,readonly`,
    "--mount",
    `type=bind,source=${root},target=/repo,readonly`,
    ...repoArtifactMask(root, artifact),
    "--workdir=/repo",
    "--entrypoint=/bin/sh",
    NATIVE_PROOF_IMAGE,
    "/repo/scripts/native-proof/stable-run.sh",
    basename(artifact),
    "host",
    "python3",
    "/repo/scripts/native-proof/reference-pool-fixture.py",
    ...(integrated ? ["reference-integration.native.ts"] : []),
  ];
}

export interface ReferencePoolReceipt {
  kind: string;
  [key: string]: unknown;
}

/**
 * Deterministically merge receipts from the concurrent `core` and `extended`
 * reference-pool shards so every section receipt kind stays intact without
 * duplicating the per-shard `qualified`/`final`/`passed` bookends.
 */
export function mergeReferencePoolReceipts(
  coreReceipts: readonly ReferencePoolReceipt[],
  extendedReceipts: readonly ReferencePoolReceipt[],
): ReferencePoolReceipt[] {
  const requirePassed = (list: readonly ReferencePoolReceipt[], name: string) => {
    if (!list.some((row) => row.kind === "qualified"))
      throw Error(`Reference pool ${name} shard omitted its qualified receipt`);
    if (!list.some((row) => row.kind === "final"))
      throw Error(`Reference pool ${name} shard omitted its final reclamation receipt`);
    if (!list.some((row) => row.kind === "passed"))
      throw Error(`Reference pool ${name} shard omitted its passed receipt`);
  };
  requirePassed(coreReceipts, "core");
  requirePassed(extendedReceipts, "extended");
  // The extended shard's last observation can sit next to the core shard's final charge.
  const core = coreReceipts.map((row) => ({ ...row, shard: "core" }));
  const coreBeforeFinal = core.filter((row) => row.kind !== "final" && row.kind !== "passed");
  const extendedBody = extendedReceipts
    .filter((row) => row.kind !== "qualified" && row.kind !== "final" && row.kind !== "passed")
    .map((row) => ({ ...row, shard: "extended" }));
  const coreEnd = core.filter((row) => row.kind === "final" || row.kind === "passed");
  return [...coreBeforeFinal, ...extendedBody, ...coreEnd];
}

if (import.meta.main) {
  try {
    if (process.platform !== "linux" || process.arch !== "x64")
      throw Error("Reference pool proof requires its qualified Linux x86_64 runtime.");
    const selected = process.argv.slice(2);
    if (
      selected.some(
        (value) => !["--integrated", "--backend=claude", "--backend=pi"].includes(value),
      ) ||
      new Set(selected.map((value) => value.split("=")[0])).size !== selected.length ||
      (selected.some((value) => value.startsWith("--backend=")) &&
        !selected.includes("--integrated"))
    )
      throw Error("Usage: prove-reference-pool.ts [--integrated [--backend=claude|--backend=pi]]");
    const integrated = selected.includes("--integrated")
      ? {
          backends: [
            selected.find((value) => value.startsWith("--backend="))?.slice(10) ?? ["claude", "pi"],
          ].flat(),
        }
      : undefined;
    if (!Bun.which("docker"))
      throw Error(
        "Reference pool proof requires Docker; run scripts/ci-runtime-setup.sh --native before offline proof.",
      );
    const image = Bun.spawnSync(["docker", "image", "inspect", NATIVE_PROOF_IMAGE], {
      stdout: "ignore",
      stderr: "pipe",
    });
    if (image.exitCode !== 0)
      throw Error(
        "Native proof image is absent; prepare scripts/native-proof/Dockerfile before entering offline runtime.",
      );
    const security = Bun.spawnSync(["docker", "info", "--format", "{{json .SecurityOptions}}"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (security.exitCode !== 0)
      throw Error("Cannot inspect Docker runtime security prerequisites.");
    const apparmor = (JSON.parse(new TextDecoder().decode(security.stdout)) as string[]).some(
      (value) => value.startsWith("name=apparmor"),
    );
    const root = resolve(import.meta.dir, ".."),
      output = join(root, "tmp", "reference-pool-proof");
    mkdirSync(output, { recursive: true });
    const bunPath = realpathSync(process.execPath);
    const head = gitResult(root, ["rev-parse", "HEAD"], { chdir: "flag", trim: true }).stdout;
    const dirty =
      gitResult(root, ["status", "--porcelain", "--untracked-files=no"], {
        chdir: "flag",
        trim: true,
      }).stdout !== "";
    const candidate = /^[0-9a-f]{40}$/.test(head) ? `${head}${dirty ? "+dirty" : ""}` : undefined;

    const runContainer = async (
      artifactDir: string,
      options?: {
        loopMinors?: readonly [number, number];
        shard?: ReferencePoolShard;
      },
    ) => {
      const containerName = `brain-kit-refpool-${options?.shard ?? "integrated"}-${crypto.randomUUID().slice(0, 8)}`;
      const child = Bun.spawn(
        referencePoolDockerArgs(root, artifactDir, apparmor, bunPath, integrated, candidate, {
          ...options,
          containerName,
        }),
        { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
      );
      const forward = (signal: NodeJS.Signals) => child.kill(signal);
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, forward);
      let code: number;
      try {
        code = await child.exited;
      } finally {
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.off(signal, forward);
        Bun.spawnSync(["docker", "rm", "--force", containerName], {
          stdout: "ignore",
          stderr: "ignore",
        });
      }
      if (code !== 0)
        throw Error(
          `Reference pool proof (${options?.shard ?? "integrated"}) failed with exit ${code}; inspect ${artifactDir}.`,
        );
    };

    if (integrated) {
      const artifact = mkdtempSync(join(output, "run-integrated-"));
      chmodSync(artifact, 0o755);
      console.log(`Reference pool proof artifacts: ${artifact}`);
      await runContainer(artifact);
      console.log(`Integrated reference proof passed (${integrated.backends.join(", ")}).`);
    } else {
      const artifact = mkdtempSync(join(output, "run-pool-"));
      chmodSync(artifact, 0o755);
      const shardDirs = REFERENCE_POOL_SHARDS.map(({ shard, loopMinors }) => {
        const dir = mkdtempSync(join(output, `run-pool-${shard}-`));
        chmodSync(dir, 0o755);
        console.log(
          `Reference pool proof (${shard}, loops ${loopMinors.join("/")}) artifacts: ${dir}`,
        );
        return { shard, loopMinors, dir };
      });
      await Promise.all(
        shardDirs.map(({ shard, loopMinors, dir }) => runContainer(dir, { shard, loopMinors })),
      );
      const coreDir = shardDirs.find((entry) => entry.shard === "core")!.dir;
      const extendedDir = shardDirs.find((entry) => entry.shard === "extended")!.dir;
      const coreReceipts = JSON.parse(
        readFileSync(join(coreDir, "reference-pool-receipts.json"), "utf8"),
      ) as ReferencePoolReceipt[];
      const extendedReceipts = JSON.parse(
        readFileSync(join(extendedDir, "reference-pool-receipts.json"), "utf8"),
      ) as ReferencePoolReceipt[];
      const merged = mergeReferencePoolReceipts(coreReceipts, extendedReceipts);
      writeFileSync(
        join(artifact, "reference-pool-receipts.json"),
        JSON.stringify(merged, null, 2),
      );
      const efficiencySource = join(extendedDir, "reference-efficiency.json");
      if (!existsSync(efficiencySource)) {
        throw Error(
          `Reference pool extended shard omitted reference-efficiency.json (${extendedDir})`,
        );
      }
      copyFileSync(efficiencySource, join(artifact, "reference-efficiency.json"));
      console.log(`Reference pool proof passed (${merged.length} merged receipts in ${artifact}).`);
    }
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}

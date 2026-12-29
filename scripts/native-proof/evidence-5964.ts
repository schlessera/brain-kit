/**
 * TEMPORARY evidence collection for #1710, reverted before PR #6726 is ready: the worker suites and
 * a look at each worker's /proc, as real root in a disposable offline container. Never proof: it
 * runs only in that PR's draft heavy feedback, after the job's normal native proof has passed
 * unchanged, and it can only fail the job. A green job alone says nothing about it: only the
 * `EVIDENCE_5964 {"kind":"complete",…}` line and its receipt.json do.
 *
 *   evidence-5964.ts root <start of the job's proof step, in ms since the epoch>
 *   evidence-5964.ts proc   in that container: inspect each worker's /proc without writing to it
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { heavyFeedbackDispatch, type CheckPlan } from "../ci-plan";
import type { Command } from "../ci-runner";
import { gitResult } from "../lib/git";
import { NATIVE_PROOF_IMAGE } from "../prove-native-host";

const ROOT = resolve(import.meta.dir, "../..");
const GIB = 1024 ** 3;
/**
 * `step` is the job's own limit, counted from the start of ci-proof.ts, so the normal proof's time
 * is already spent from it. Nothing starts unless it can end, killed if need be, `reserve` earlier.
 */
const LIMITS = {
  step: 45 * 60_000,
  reserve: 3 * 60_000,
  root: 20 * 60_000,
  grace: 60_000,
  /** A cancelled step is killed about ten seconds after its first signal. */
  cancel: 5_000,
  reap: 15_000,
  /** How long a creation that failed for its client may still finish in the daemon. */
  late: 10_000,
  free: 10 * GIB,
  log: 32 * 1024 ** 2,
};
type Limits = typeof LIMITS;

/** The evidence `runtime_host` job 2/3 adds, for exactly one draft PR's dispatched head. */
export function evidenceCommands(
  category: string,
  shard: string | undefined,
  plan: Pick<CheckPlan, "cadence">,
  head: string,
  env: NodeJS.ProcessEnv = process.env,
): Command[] {
  if (category !== "runtime_host" || shard !== "2/3" || plan.cadence !== "feedback-heavy")
    return [];
  if (!env.GITHUB_EVENT_PATH) return [];
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  if (!heavyFeedbackDispatch(env, event)) return [];
  if (String(event.inputs.pr) !== "6726") return [];
  // This job was meant to collect: passing without the evidence would mislead.
  if (event.inputs.head_sha !== head) throw Error("EVIDENCE_GATE: not the dispatched head");
  return [
    {
      name: "TEMPORARY #1710 root evidence",
      argv: [
        process.execPath,
        join(ROOT, "scripts/native-proof/evidence-5964.ts"),
        "root",
        String(Math.floor(performance.timeOrigin)),
      ],
    },
  ];
}

const say = (kind: string, facts: Record<string, unknown>) =>
  console.log(`EVIDENCE_5964 ${JSON.stringify({ kind, at: new Date().toISOString(), ...facts })}`);
/** At most `cap` bytes from the start of a file, however far it has grown. */
export function readHead(path: string, cap: number): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(fstatSync(fd).size, cap));
    let size = 0;
    for (let read = -1; read !== 0 && size < buffer.length; size += read)
      read = readSync(fd, buffer, size, buffer.length - size, size);
    return buffer.subarray(0, size).toString();
  } finally {
    closeSync(fd);
  }
}
const output = (argv: string[]) => {
  const child = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (child.exitCode !== 0) throw Error(`${argv[0]} failed: ${child.stderr.toString().trim()}`);
  return child.stdout.toString().trim();
};

const freeBytes = () => {
  const { bavail, bsize } = statfsSync(ROOT);
  return bavail * bsize;
};
/** Why a command of `length` may not start now, or nothing. */
export function budgetProblem(
  now: number,
  stepStart: number,
  length: number,
  free: number,
  limits: Limits = LIMITS,
): string | undefined {
  if (!Number.isFinite(stepStart) || stepStart > now) return "EVIDENCE_STEP_START_INVALID";
  if (now + length + limits.grace + limits.reap > stepStart + limits.step - limits.reserve)
    return `EVIDENCE_TIME_BUDGET: ${Math.round((now - stepStart) / 1000)} s of the step are spent`;
  if (!(free >= limits.free)) return `EVIDENCE_DISK_BUDGET: ${free} bytes free`;
}

/**
 * One command with its output in `log`. It is stopped at `limit`, when the log grows past its cap or
 * when the disk falls below its floor, or on `cancel`: SIGTERM so it can clean up, then SIGKILL
 * after a grace, or at once when it keeps writing past twice the cap.
 */
export async function bounded(
  argv: string[],
  log: string,
  limit: number,
  limits: Limits = LIMITS,
  free = freeBytes,
  cancel?: AbortSignal,
) {
  const fd = openSync(log, "w"),
    began = Date.now();
  const child = Bun.spawn(argv, { cwd: ROOT, stdin: "ignore", stdout: fd, stderr: fd });
  closeSync(fd);
  let stopped: string | null = null,
    kill: ReturnType<typeof setTimeout> | undefined;
  const reaped = Promise.withResolvers<null>();
  const size = () => statSync(log).size;
  const finish = () => {
    clearTimeout(kill);
    child.kill("SIGKILL");
    kill = setTimeout(() => reaped.resolve(null), limits.reap);
  };
  const stop = (why: string, grace = limits.grace) => {
    if (stopped) return;
    stopped = why;
    child.kill("SIGTERM");
    kill = setTimeout(finish, grace);
  };
  const cancelled = () => stop(`a ${cancel!.reason}`, limits.cancel);
  if (cancel?.aborted) cancelled();
  else cancel?.addEventListener("abort", cancelled, { once: true });
  let flooded = false;
  const watch = setInterval(() => {
    try {
      if (size() > limits.log * 2 && !flooded) {
        flooded = true;
        stop(`its ${limits.log} byte log cap`);
        finish();
      } else if (size() > limits.log) stop(`its ${limits.log} byte log cap`);
      else if (Date.now() - began > limit) stop(`its ${limit / 1000} s bound`);
      else if (free() < limits.free) stop(`the ${limits.free} byte disk floor`);
    } catch (error) {
      // Thrown from a timer, this would end the process before its cleanup.
      stop(`a failed watch: ${error}`);
    }
  }, 250);
  const exit = await Promise.race([child.exited, reaped.promise]);
  clearInterval(watch);
  clearTimeout(kill);
  cancel?.removeEventListener("abort", cancelled);
  if (size() > limits.log) stopped ??= `its ${limits.log} byte log cap`;
  return {
    exit: exit ?? -1,
    stopped: exit === null ? `${stopped}, and it did not end after SIGKILL` : stopped,
    seconds: (Date.now() - began) / 1000,
    text: readHead(log, limits.log),
  };
}

/**
 * The bubblewrap whose source was reviewed for #1710; the root script holds the same two values and
 * says where the hash comes from. It refuses any other before a sandbox starts.
 */
const BWRAP = {
  package: "0.9.0-1ubuntu0.3",
  version: "bubblewrap 0.9.0",
  sha256: "e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71",
};
/** Docker Engine versions whose own setting writes at a container's start were read for #1710. */
const ENGINES = ["Engine 28.0.4", "Engine 29.1.3"];
/** The one image ID whose build log was read; a cache miss builds another. Recorded, not required. */
const LOGGED_IMAGE = {
  id: "sha256:81ec948d892edc2ef543809824907c50eeb2672b46c219f45d7df343a91e6081",
  log: "run 50062799136, job 154338290578",
};

/**
 * Files and directories the container's root cannot read: it has no DAC_OVERRIDE and does not own
 * the checkout, so only the permissions for others count. Looked up before a container exists.
 */
export const unreadable = (dir: string): string[] =>
  output([
    ...["find", dir, "(", "-path", join(dir, "tmp"), "-o", "-path", join(dir, ".git"), ")"],
    ...["-prune", "-o", "(", "-type", "f", "!", "-perm", "-004", "-o", "-type", "d"],
    ...["!", "-perm", "-005", ")", "-print"],
  ])
    .split("\n")
    .filter(Boolean)
    .map((path) => relative(dir, path) || ".");

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const SECCOMP = join(ROOT, "scripts/native-proof/seccomp.json");

function identity() {
  if (gitResult(ROOT, ["status", "--porcelain", "--untracked-files=no"], { trim: true }).stdout)
    throw Error("EVIDENCE_CHECKOUT_MODIFIED");
  const [image] = JSON.parse(output(["docker", "image", "inspect", NATIVE_PROOF_IMAGE]));
  if (!/^sha256:[0-9a-f]{64}$/.test(image?.Id ?? "")) throw Error("EVIDENCE_IMAGE_UNIDENTIFIED");
  const proof = (name: string) => sha256(join(ROOT, "scripts/native-proof", name));
  return {
    head: gitResult(ROOT, ["rev-parse", "HEAD"], { trim: true }).stdout,
    tree: gitResult(ROOT, ["rev-parse", "HEAD^{tree}"], { trim: true }).stdout,
    run: process.env.GITHUB_RUN_ID ?? null,
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    job: process.env.GITHUB_JOB ?? null,
    runner: process.env.ImageVersion ?? null,
    bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
    bunSha256: sha256(process.execPath),
    kernel: output(["uname", "-r"]),
    // A content digest: the same ID is the same image, whatever the tag says.
    image: image.Id as string,
    imageBuildLog: image.Id === LOGGED_IMAGE.id ? LOGGED_IMAGE.log : null,
    imageDigests: image.RepoDigests ?? [],
    imageCreated: image.Created ?? null,
    layers: image.RootFS?.Layers ?? [],
    dockerfileSha256: proof("Dockerfile"),
    seccompSha256: proof("seccomp.json"),
    // The profile file this checkout's job setup loads. The container's label shows only its name.
    apparmorSha256: proof("apparmor.profile"),
    docker: output(["docker", "info", "--format", "{{.ServerVersion}} {{json .SecurityOptions}}"]),
    // runc makes Docker's own setting writes, so its version belongs to the evidence.
    engine: JSON.parse(
      output(["docker", "version", "--format", "{{json .Server.Components}}"]),
    ).map((part: any) => `${part.Name} ${part.Version}`),
    cpus: navigator.hardwareConcurrency,
  };
}

const ROOT_CAPS = ["SYS_ADMIN", "NET_ADMIN", "SETUID", "SETGID", "SETFCAP"];
const PROFILE = "brain-kit-native-proof";
const SCRIPT = "/repo/scripts/native-proof/evidence-5964-root.sh";

/**
 * The native proof container's boundary. NET_ADMIN is only for the trusted outer sandbox's own
 * loopback in this disposable offline fixture (#1710). Created first, inspected, then started.
 */
export function rootEvidenceArgs(name: string): string[] {
  return [
    ...["docker", "create", "--name", name, "--init", "--pull=never", "--network=none"],
    "--cap-drop=ALL",
    ...ROOT_CAPS.map((cap) => `--cap-add=${cap}`),
    "--security-opt=no-new-privileges",
    `--security-opt=seccomp=${SECCOMP}`,
    `--security-opt=apparmor=${PROFILE}`,
    "--security-opt=systempaths=unconfined",
    ...["--mount", `type=bind,source=${process.execPath},target=/usr/local/bin/bun,readonly`],
    ...["--mount", `type=bind,source=${ROOT},target=/repo,readonly`],
    ...["--mount", "type=tmpfs,destination=/repo/tmp,tmpfs-mode=0755"],
    ...["--workdir=/repo", "--entrypoint=/bin/bash", NATIVE_PROOF_IMAGE],
    SCRIPT,
  ];
}

const SENSITIVE_NAME = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE/i;

/** What Docker says about the created container, against the boundary above. Names only, never values. */
export function isolationProblems(container: any, image: string): string[] {
  const host = container?.HostConfig ?? {},
    config = container?.Config ?? {},
    empty = (value: unknown) => !value || Object.keys(value as object).length === 0,
    security: string[] = [...(host.SecurityOpt ?? [])].sort(),
    caps = (host.CapAdd ?? []).map((cap: string) => cap.replace(/^CAP_/, "")).sort(),
    // Every field Docker reports for a mount, so an unknown option is a difference too.
    requested = (host.Mounts ?? []).map((mount: any) => canonical(mount)).sort(),
    resolved = (container?.Mounts ?? [])
      .filter((mount: any) => mount.Type !== "tmpfs")
      .map((mount: any) =>
        [mount.Type, mount.Source, mount.Destination, mount.RW, mount.Propagation].join(" "),
      )
      .sort();
  const required: Record<string, boolean> = {
    "not running yet": container?.State?.Status === "created",
    "the identified image": image.startsWith("sha256:") && container?.Image === image,
    "only the collector's command":
      String(config.Entrypoint) === "/bin/bash" &&
      String(config.Cmd) === SCRIPT &&
      config.WorkingDir === "/repo" &&
      empty(config.Healthcheck),
    "the image's root user": ["", "0", "root"].includes(config.User ?? "") && empty(host.GroupAdd),
    "no network":
      host.NetworkMode === "none" &&
      [host.PortBindings, host.Links, host.ExtraHosts].every(empty) &&
      !host.PublishAllPorts,
    "not privileged": host.Privileged === false,
    "only the named capabilities":
      String(caps) === String([...ROOT_CAPS].sort()) && String(host.CapDrop) === "ALL",
    "exactly no new privileges, the native proof seccomp filter and its AppArmor profile":
      security.length === 3 &&
      security[0] === `apparmor=${PROFILE}` &&
      /^no-new-privileges(?:[:=]true)?$/.test(security[1]!) &&
      sameJson(security[2]!.replace(/^seccomp=/, ""), readFileSync(SECCOMP, "utf8")),
    // Requested ones only: Docker's own two network settings do not show here (see the root script).
    "no requested sysctls": empty(host.Sysctls),
    "Docker's own runtime, started once and never adjusted":
      host.Runtime === "runc" &&
      ["", "no"].includes(host.RestartPolicy?.Name) &&
      !host.RestartPolicy.MaximumRetryCount &&
      host.OomScoreAdj === 0 &&
      !host.OomKillDisable &&
      host.Init === true &&
      empty(host.Annotations),
    "private namespaces":
      [host.PidMode, host.UTSMode, host.UsernsMode].every((mode) => !mode) &&
      ["", "private"].includes(host.IpcMode ?? "") &&
      ["", "private"].includes(host.CgroupnsMode ?? "") &&
      !host.CgroupParent,
    "no devices":
      empty(host.Devices) && empty(host.DeviceCgroupRules) && empty(host.DeviceRequests),
    "only the read-only checkout, Bun and a tmpfs":
      String(requested) ===
        String(
          [
            { Type: "bind", Source: ROOT, Target: "/repo", ReadOnly: true },
            {
              Type: "bind",
              Source: process.execPath,
              Target: "/usr/local/bin/bun",
              ReadOnly: true,
            },
            { Type: "tmpfs", Target: "/repo/tmp", TmpfsOptions: { Mode: 0o755 } },
          ]
            .map(canonical)
            .sort(),
        ) &&
      String(resolved) ===
        String(
          [
            `bind ${ROOT} /repo false rprivate`,
            `bind ${process.execPath} /usr/local/bin/bun false rprivate`,
          ].sort(),
        ) &&
      [host.Binds, host.VolumesFrom, host.Tmpfs, config.Volumes].every(empty),
    // The approved relaxation, whole and unextended: Docker reports it as two empty lists.
    "exactly the lifted system paths": [host.MaskedPaths, host.ReadonlyPaths].every(
      (paths) => Array.isArray(paths) && paths.length === 0,
    ),
    "no credential-shaped variable name": (config.Env ?? []).every(
      (entry: string) => !SENSITIVE_NAME.test(entry.split("=", 1)[0]!),
    ),
  };
  return Object.keys(required).filter((name) => !required[name]);
}
/** JSON with sorted keys. */
function canonical(value: any): string {
  return JSON.stringify(value, (_, inner) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
}
function sameJson(left: string, right: string) {
  try {
    return canonical(JSON.parse(left)) === canonical(JSON.parse(right));
  } catch {
    return false;
  }
}

type Fact = Record<string, any> & { kind: string };
const INSPECTED = [
  "inspection uncovered-fixture",
  "inspection covered-fixture",
  "inspection ordinary-worker",
  "inspection restricted-worker",
];
const SEQUENCE = [
  ...["identity", "value-detector", "control"],
  ...[...INSPECTED, "values-equal inspection-first"],
  ...["values-equal suites-first", "suite suites-first"],
  ...["values-equal outer-proc-restored", "suite outer-proc-restored"],
  ...["values-equal suites-restored", "suite suites-restored"],
  ...[...INSPECTED, "values-equal inspection-restored"],
  ...["values-equal everything", "complete"],
];
const SUITES = [
  "tests/autonomous-containment.test.ts",
  "tests/claude-worker.test.ts",
  "tests/outer-sandbox.test.ts",
  "tests/policy-write-boundary.test.ts",
];
/** 4 + 4 + 3 + 21, in the order above. */
const CASES = 32;
const FACT = "EVIDENCE_1710_FACT ";

/** The facts the container recorded, and why they are not the whole evidence, or nothing. */
export function evidenceFacts(
  text: string,
  bun: { version: string; sha256: string },
): { facts: Fact[]; problems: string[] } {
  const lines = text.split("\n");
  let facts: Fact[];
  try {
    facts = lines
      .filter((line) => line.startsWith(FACT))
      .map((line) => JSON.parse(line.slice(FACT.length)));
  } catch {
    return { facts: [], problems: ["an unreadable fact"] };
  }
  const label = (fact: Fact) => [fact.kind, fact.name ?? fact.after].filter(Boolean).join(" "),
    seen = facts.map(label);
  if (String(seen) !== String(SEQUENCE))
    return { facts, problems: [`the facts are ${seen.join(", ") || "none"}`] };
  const is = (fact: Fact, want: Record<string, string>) =>
    Object.entries(want).every(([key, value]) => fact[key] === value);
  const holds = (fact: Fact): boolean => {
    if (fact.kind === "identity")
      return (
        is(fact, {
          uid: "0",
          uid_map: "0 0 4294967295",
          caps: "00000000802010c0",
          apparmor: `${PROFILE} (enforce)`,
          bun: bun.version,
          bun_sha256: bun.sha256,
          bwrap: BWRAP.version,
          bwrap_sha256: BWRAP.sha256,
        }) && ` ${fact.packages} `.includes(` bubblewrap ${BWRAP.package} `)
      );
    if (fact.kind === "value-detector")
      return is(fact, { files: "7", changed: "7", missing: "7", restored: "equal" });
    if (fact.kind === "control") return is(fact, { outer_proc_exit: "1", fixed_exit: "0" });
    if (fact.kind === "values-equal") return fact.compared === "7";
    if (fact.kind === "inspection") return inspectionHolds(fact);
    if (fact.kind === "complete") return fact.facts === String(SEQUENCE.length - 1);
    if (fact.name !== "outer-proc-restored")
      return is(fact, {
        ...{ exit: "0", pass: String(CASES), fail: "0", skip: "0" },
        ...{ covered_sandboxes: "0", failed_files: "" },
      });
    return (
      is(fact, {
        ...{ exit: "1", skip: "0" },
        ...{ covered_sandboxes: "3", failed_files: SUITES.join(" ") },
      }) &&
      Number(fact.fail) >= SUITES.length &&
      Number(fact.pass) + Number(fact.fail) === CASES
    );
  };
  const problems = facts
    .filter((fact) => !holds(fact))
    .map((fact) => `${label(fact)} does not hold`);
  if (!lines.findLast((line) => line.trim())?.startsWith(FACT))
    problems.push("output after the last fact");
  return { facts, problems };
}

/** Removes the container and looks for it again. Returns why it may remain, or nothing. */
async function removal(name: string, remove: string[]): Promise<string | undefined> {
  let problem = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await Bun.sleep(1_000);
    const run = (argv: string[]) =>
      Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    try {
      // Its own failure is only reported: an absent container is fine, since `create` may have failed.
      const removed = run(remove),
        left = run(["docker", "ps", "--all", "--quiet", "--filter", `name=^/?${name}$`]);
      if (left.exitCode === 0 && !left.stdout.toString().trim()) return;
      problem = `rm exit ${removed.exitCode}, ps exit ${left.exitCode}: ${removed.stderr.toString().trim()}`;
    } catch (error) {
      problem = String(error);
    }
  }
  return `EVIDENCE_ROOT_CONTAINER_REMAINED ${name}: ${problem}`;
}

async function root(stepStart: number) {
  const dir = join(ROOT, "tmp/worker-identity-proof/evidence-1710"),
    receipt = join(dir, "receipt.json"),
    name = `brain-kit-evidence-1710-${crypto.randomUUID().slice(0, 8)}`,
    problem = budgetProblem(Date.now(), stepStart, LIMITS.root, freeBytes());
  if (process.env.GITHUB_RUN_ATTEMPT !== "1")
    throw Error("EVIDENCE_ONE_RUN: the ruling on #1710 covers one run and no retries");
  if (existsSync(dir)) throw Error("EVIDENCE_ONE_RUN: this checkout already holds evidence");
  if (problem) throw Error(problem);
  const who = identity(),
    argv = rootEvidenceArgs(name),
    remove = ["docker", "rm", "--force", "--volumes", name];
  mkdirSync(dir, { recursive: true });
  say("identity", { ...who, argv: argv.map((arg) => arg.replaceAll(ROOT, "<repo>")) });
  if (!who.docker.includes("name=apparmor") || /name=(?:rootless|userns)/.test(who.docker))
    throw Error("EVIDENCE_ROOT_HOST_UNQUALIFIED: needs rootful Docker with AppArmor");
  if (!who.engine.some((part: string) => ENGINES.includes(part)))
    throw Error(`EVIDENCE_ROOT_ENGINE_UNREVIEWED: ${who.engine.join(", ")}`);
  const closed = unreadable(ROOT);
  say("unreadable", { files: closed.length, sample: closed.slice(0, 5) });
  if (closed.some((path) => !path.split("/").includes("node_modules")))
    throw Error("EVIDENCE_ROOT_CHECKOUT_UNREADABLE: the container's root could not read it");
  // A cancelled step may be killed soon after its first signal, so the container goes at once.
  // Nothing here survives SIGKILL: then only the end of the disposable machine removes it.
  const cancel = new AbortController(),
    signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const,
    interrupt = (signal: NodeJS.Signals) => {
      cancel.abort(signal);
      Bun.spawn(remove, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    },
    // Lets a signal that arrived during a synchronous call be seen.
    uncancelled = async () => {
      await Bun.sleep(0);
      if (cancel.signal.aborted) throw Error(`EVIDENCE_CANCELLED by ${cancel.signal.reason}`);
    };
  for (const signal of signals) process.on(signal, interrupt);
  let evidence: Record<string, unknown> | undefined,
    created = false;
  const failures: unknown[] = [];
  try {
    const inspectContainer = () => JSON.parse(output(["docker", "inspect", name]))[0];
    output(argv);
    created = true;
    const missing = isolationProblems(inspectContainer(), who.image);
    if (missing.length) throw Error(`EVIDENCE_ROOT_ISOLATION: missing ${missing.join(", ")}`);
    say("root-isolation", { verified: true, caps: ROOT_CAPS, relaxed: "systempaths=unconfined" });
    await uncancelled();
    const result = await bounded(
      ["docker", "start", "--attach", name],
      join(dir, "root.log"),
      LIMITS.root,
      LIMITS,
      freeBytes,
      cancel.signal,
    );
    console.log(result.text);
    if (result.exit !== 0 || result.stopped)
      throw Error(
        `EVIDENCE_ROOT_FAILED exit ${result.exit}${result.stopped ? `, stopped at ${result.stopped}` : ""}`,
      );
    const { Status, ExitCode, OOMKilled, Error: failure } = inspectContainer().State;
    if (Status !== "exited" || ExitCode !== 0 || OOMKilled !== false || failure)
      throw Error(`EVIDENCE_ROOT_STATE ${JSON.stringify({ Status, ExitCode, OOMKilled })}`);
    const { facts, problems } = evidenceFacts(result.text, {
      version: Bun.version,
      sha256: who.bunSha256,
    });
    if (problems.length) throw Error(`EVIDENCE_ROOT_INCOMPLETE: ${problems.join("; ")}`);
    await uncancelled();
    evidence = { container: { Status, ExitCode, OOMKilled }, seconds: result.seconds, facts };
  } catch (error) {
    failures.push(error);
  }
  let remained = await removal(name, remove);
  if (!created) {
    // The daemon may still finish what its client gave up on. Nothing would ever start it.
    await Bun.sleep(LIMITS.late);
    remained = await removal(name, remove);
  }
  if (remained) failures.push(Error(remained));
  await uncancelled().catch((error) => failures.push(error));
  for (const signal of signals) process.off(signal, interrupt);
  if (failures.length) {
    for (const failure of failures) console.error(failure);
    throw Error(`EVIDENCE_ROOT_NOT_COLLECTED: ${failures.length} problem(s) above`);
  }
  const complete = { ...who, argv, removed: true, ...evidence };
  writeFileSync(receipt, `${JSON.stringify(complete, null, 2)}\n`);
  say("complete", {
    receipt: receipt.replace(`${ROOT}/`, ""),
    sha256: sha256(receipt),
    facts: SEQUENCE.length,
  });
}

/**
 * Runs inside a sandbox and only looks: access(2) answers EROFS on a read-only mount without
 * opening anything. It never opens a file for writing.
 */
export const inspector = (
  at: string,
) => `import {accessSync,constants,lstatSync,readdirSync,readFileSync} from "node:fs";
const at=${JSON.stringify(at)},writable=[];let visited=0;
const access=(path)=>{try{accessSync(path,constants.W_OK);return "writable"}catch(e){return e.code}};
const walk=(dir)=>{let names;try{names=readdirSync(dir)}catch{return}
  for(const name of names){const path=dir+"/"+name;let info;try{info=lstatSync(path)}catch{continue}
    if(info.isSymbolicLink())continue;visited++;
    if(access(path)==="writable")writable.push(path);
    if(info.isDirectory())walk(path)}};
walk(at);
const mounts=readFileSync("/proc/self/mountinfo","utf8").trim().split("\\n").map(l=>l.split(" "))
  .filter(f=>f[4]===at||f[4].startsWith(at+"/")).map(f=>[f[4],f[5].split(",")[0]]);
console.log(JSON.stringify({visited,sysctl:access(at+"/sys/kernel/panic"),writable:writable.length,sample:writable.slice(0,5),mounts}));`;

type Inspection = {
  visited: number;
  sysctl: string;
  writable: number;
  sample: string[];
  mounts: [string, string][];
};

/** Why the inspected tree is not wholly read-only, or nothing. */
export function readOnlyProblems(seen: Inspection): string[] {
  return [
    ...(seen.visited > 0 ? [] : ["nothing was inspected"]),
    ...(seen.sysctl === "EROFS" ? [] : [`access to sys/kernel/panic: ${seen.sysctl}`]),
    ...(seen.writable === 0 ? [] : [`${seen.writable} writable paths`]),
    ...(seen.mounts.length && seen.mounts.every(([, mode]) => mode === "ro")
      ? []
      : [`mounts: ${JSON.stringify(seen.mounts)}`]),
  ];
}

/**
 * What an inspection has to show, judged again from its raw answers: a real exit status 0, an
 * ordinary-file control that was caught, and a wholly read-only /proc in each worker.
 */
function inspectionHolds(fact: Record<string, any>): boolean {
  const problems = readOnlyProblems(fact.seen);
  if (fact.exit !== 0 || fact.signal !== null || String(problems) !== String(fact.problems))
    return false;
  if (fact.name === "uncovered-fixture") return problems.length === 3 && fact.seen.writable === 3;
  // A worker's own /proc has hundreds of entries; a handful would not be one.
  return problems.length === 0 && fact.seen.visited >= (fact.name === "covered-fixture" ? 3 : 100);
}

/** #1710: each root worker's /proc is wholly read-only, by inspection alone. */
async function proc() {
  const { launchFixtureAgentWorker } =
    await import("../../packages/host-runtime/tests/helpers/worker-startup-view-fixture");
  const dir = mkdtempSync(join(ROOT, "tmp/evidence-proc-"));
  const seen = async (name: string, child: any) => {
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw Error(`EVIDENCE_PROC_INSPECTION ${name} exited ${exit}: ${err}`);
    const found: Inspection = JSON.parse(out),
      fact = {
        ...{ kind: "inspection", name, exit, signal: child.signalCode ?? null },
        ...{ problems: readOnlyProblems(found), seen: found },
      };
    console.log(FACT + JSON.stringify(fact));
    if (!inspectionHolds(fact)) throw Error(`EVIDENCE_PROC_INSPECTION ${name}: ${fact.problems}`);
  };
  // The detector's own control: ordinary files on an ordinary mount, never a kernel interface.
  const fake = join(dir, "fixture"),
    fakeFile = join(fake, "sys/kernel/panic");
  mkdirSync(join(fake, "sys/kernel"), { recursive: true });
  writeFileSync(fakeFile, "Ithaca\n");
  for (const cover of [false, true]) {
    const at = "/tmp/evidence-fixture",
      name = cover ? "covered-fixture" : "uncovered-fixture";
    await seen(
      name,
      Bun.spawn(
        [
          ...["bwrap", "--unshare-user", "--ro-bind", "/", "/", "--dev", "/dev", "--tmpfs", "/tmp"],
          ...["--bind", fake, at, ...(cover ? ["--remount-ro", at] : [])],
          ...[process.execPath, "-e", inspector(at)],
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 },
      ),
    );
  }
  if (readFileSync(fakeFile, "utf8") !== "Ithaca\n") throw Error("EVIDENCE_FIXTURE_BYTES");
  const brain = join(dir, "brain"),
    relay = join(dir, "relay");
  mkdirSync(brain);
  mkdirSync(relay, { mode: 0o700 });
  const server = Bun.serve({
    unix: join(relay, "relay.sock"),
    fetch: () => new Response("ithaca"),
  });
  chmodSync(join(relay, "relay.sock"), 0o600);
  try {
    for (const mode of ["ordinary", "restricted"]) {
      const worker = launchFixtureAgentWorker({
        brainPath: brain,
        command: [process.execPath, "-e", inspector("/proc")],
        env: { HOME: "/tmp" },
        ...(mode === "restricted"
          ? { restricted: { readPaths: [process.execPath], inferenceDir: relay } }
          : {}),
      });
      worker.stdin.end();
      await seen(`${mode}-worker`, worker);
    }
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] === "root") await root(Number(process.argv[3]));
    else if (process.argv[2] === "proc") await proc();
    else throw Error("Usage: evidence-5964.ts root <step start in ms> | proc");
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

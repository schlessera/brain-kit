/**
 * #4206: the host's Google masks under a separate worker identity, run by
 * `google-credential.test.ts` in a namespace of its own: `/opt` is a fresh
 * tmpfs and this process is its root (uid 0 maps to the test's own user), so
 * the original layouts lie outside every host mask (`HOST_MASKS`) and the
 * launcher's widening runs for real, with no second user. Credentialed and
 * synchronous maintenance run as the server, so the identity helper is only qualified,
 * never run. The parent-repository case uses a private `/root` tmpfs so its
 * homes fold into a host mask before Git binds their parent back. Prints one JSON line.
 */
import { dlopen, ptr, read } from "bun:ffi";
import { chmodSync, chownSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_TOKEN_FILE } from "@schlessera/brain-common/internal/google-token";
import { gitResult } from "../../../core/tests/git-fixture.js";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { brainGitSync, runMaintenanceWorker } from "../../../host-runtime/src/server/maintenance-worker.js";
import { parseMountinfo, WORKER_NAMESPACE_SEAL } from "../../../host-runtime/src/server/namespace-qualification.js";
import { workerCommand, workerMaskCover, type WorkerLaunch } from "../../../host-runtime/src/server/worker-launcher.js";
import { holdLiveViewBarriers, privateHomeMasks, registerWorkerPrivateHomes, WorkerPrivateHomeError, type HomeBarrierReliance, type WorkerFilesystemReads } from "../../../host-runtime/src/server/worker-private-homes.js";
import { unqualifiedLaunches, workerPrivateStateProviders, type WorkerPrivateStateEvent } from "../../../host-runtime/src/server/worker-private-state.js";
import { createFixtureWorkerStartupView } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { createHostBoundary } from "../../src/brain/host-boundary.js";
import { operationalStateMasks } from "../../src/brain/operational-state.js";
import { checkGoogleHome, googleHomeAreas, googleHostLayout, googleWorkerMasks } from "../../src/google/home.js";

const dbPath = "/opt/state/ui.db";
// Odysseus's brain and Google home sit under a server-owned 0700 directory
// the worker identity cannot pass, and so does the standalone default home in
// his server's HOME; Ithaca's are all under searchable directories.
const directories: [path: string, mode: number][] = [
  ["/opt/odysseus", 0o700], ["/opt/odysseus/brain", 0o755], ["/opt/odysseus/google-home", 0o700],
  ["/opt/ithaca", 0o755], ["/opt/ithaca/brain", 0o755], ["/opt/ithaca/google-home", 0o700],
  ["/opt/odysseus-server-home", 0o755], ["/opt/odysseus-server-home/.local", 0o700], ["/opt/odysseus-server-home/.local/share/brain/google", 0o700],
  ["/opt/ithaca-server-home", 0o755], ["/opt/ithaca-server-home/.local", 0o755], ["/opt/ithaca-server-home/.local/share", 0o755],
  ["/opt/ithaca-server-home/.local/share/brain", 0o755], ["/opt/ithaca-server-home/.local/share/brain/google", 0o700],
  ["/opt/state", 0o755],
  // #5589 review F2: Penelope's home alone lies behind a server-owned 0700 directory; her brain and HOME lie apart.
  ["/opt/penelope", 0o700], ["/opt/penelope/google-home", 0o700], ["/opt/penelope-brain", 0o755], ["/opt/penelope-server-home", 0o755],
  // #5612: Telemachus's brain lies under a server-owned 0700 directory, and his home under another one below it.
  ["/opt/telemachus", 0o700], ["/opt/telemachus/brain", 0o755], ["/opt/telemachus/vault", 0o700], ["/opt/telemachus/vault/google-home", 0o700],
  ["/opt/telemachus-server-home", 0o755],
  // #5612 item 49: Eurycleia's brain and home lie under a server-owned directory whose mode bits close it, and whose access ACL opens it.
  ["/opt/eurycleia", 0o700], ["/opt/eurycleia/brain", 0o755], ["/opt/eurycleia/google-home", 0o700],
  ["/opt/eurycleia-server-home", 0o755],
  // Below it, a vault whose mode bits close it and which no ACL opens, with a second home inside.
  ["/opt/eurycleia/vault", 0o700], ["/opt/eurycleia/vault/google-home", 0o700],
  // #5612 item 59: Laertes's brain and home lie under a server-owned directory whose mode bits close it, and no ACL opens it yet.
  ["/opt/laertes", 0o700], ["/opt/laertes/brain", 0o755], ["/opt/laertes/google-home", 0o700], ["/opt/laertes-server-home", 0o755],
  // #5612 item 88: Mentor's brain and home lie under a server-owned directory in the server's own group, closed at boot.
  ["/opt/mentor", 0o700], ["/opt/mentor/brain", 0o755], ["/opt/mentor/google-home", 0o700], ["/opt/mentor-server-home", 0o755],
  // Three more in that group, each over a home: one an ACL will close to its owning group, one it will open, one with none.
  ["/opt/mentor-covers", 0o755], ["/opt/mentor-covers/closed", 0o700], ["/opt/mentor-covers/closed/google-home", 0o700],
  ["/opt/mentor-covers/open", 0o700], ["/opt/mentor-covers/open/google-home", 0o700],
  ["/opt/mentor-covers/plain", 0o710], ["/opt/mentor-covers/plain/google-home", 0o700],
  ...(process.argv[2] === "parent" ? [
    ["/root/odysseus", 0o700], ["/root/odysseus/brain", 0o755], ["/root/odysseus/brain/.brain/scratch", 0o755], ["/root/odysseus/google-home", 0o700],
    ["/root/odysseus/.local/share/brain/google", 0o700], ["/root/odysseus/private-state", 0o700], ["/root/odysseus/native-private", 0o700],
  ] as [string, number][] : []),
];
for (const [path, mode] of directories) { mkdirSync(path, { recursive: true }); chmodSync(path, mode); }

/** Credentialed plan; without exact masks, also the historical separate-identity mask-widening control (not an identity launch). */
function plan(brain: string, serverHome: string, maskPaths: readonly string[], exactMaskPaths?: readonly string[]) {
  try {
    const argv = workerCommand({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
      maintenance: { network: false, credentials: true, home: { path: serverHome }, readPaths: [process.execPath], maskPaths, ...(exactMaskPaths ? { exactMaskPaths } : {}) } });
    return { ok: true as const, tmpfs: argv.flatMap((arg, index) => arg === "--tmpfs" ? [argv[index + 1]!] : []) };
  } catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
}

/**
 * #5565: a launch planned before and after the brain's host registers the
 * homes boot named. Today's launches, laid with boot's own masks, plan the
 * same argv: the check adds no mask a separate identity could not lay.
 */
function unchanged(brain: string, homes: Parameters<typeof registerWorkerPrivateHomes>[1]["homes"], input: () => WorkerLaunch) {
  const planned = () => { try { return { argv: workerCommand(input()) }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; } };
  const before = planned();
  const dispose = registerWorkerPrivateHomes(brain, { homes });
  let after: ReturnType<typeof planned>;
  try { after = planned(); } finally { dispose(); }
  return { ok: "argv" in after, same: JSON.stringify(after) === JSON.stringify(before), ...("error" in after ? { error: after.error } : {}) };
}

/**
 * Boot for a brain under `root` (or at `brain`), its home and the server's
 * HOME. `reads` declares how a directory's filesystem reads, as a test may
 * (`WorkerFilesystemReads`); the namespace's own otherwise.
 */
function boot(root: string, serverHome: string, options: { brain?: string; reads?: WorkerFilesystemReads } = {}) {
  const brain = options.brain ?? join(root, "brain"), home = join(root, "google-home");
  const layout = googleHostLayout({ brainPath: brain, dbPath, serverHome });
  const masks = googleWorkerMasks(home, layout, { hold: true, ...options.reads });
  // What the app hands every maintenance worker: its operational state's masks, then the Google masks.
  const list = [...operationalStateMasks({ brainPath: brain, dbPath, privateStatePaths: [] }), ...masks.paths];
  return { brain, serverHome, layout, masks, result: {
    home, standalone: join(serverHome, ".local/share/brain/google"), masks: masks.paths, unreachable: masks.home.unreachable === true, held: typeof masks.home.descriptor === "number",
    check: checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home, ...options.reads }),
    plan: plan(brain, serverHome, [...new Set([...list, ...masks.serverPaths])], masks.serverPaths),
    // Preserve the old widening-control argv byte-for-byte, using only the separate identity's list.
    separatePlan: plan(brain, serverHome, list),
    // The control: the same list with the home's mask, which the launcher must widen over the brain.
    control: plan(brain, serverHome, [...list, home]),
    registered: {
      // An agent worker runs as the separate identity, with the separate identity's list.
      agent: unchanged(brain, masks.homes, () => ({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        sandbox: { brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath], maskPaths: list } })),
      // Credential-free maintenance the helper runs, with the same list.
      separateMaintenance: unchanged(brain, masks.homes, () => ({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        maintenance: { network: false, credentials: false, readPaths: [process.execPath], maskPaths: list, separateIdentity: true } })),
      // Credentialed maintenance runs as the server, with the exact masks.
      serverMaintenance: unchanged(brain, masks.homes, () => ({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        maintenance: { network: false, credentials: true, home: { path: serverHome }, readPaths: [process.execPath], maskPaths: [...new Set([...list, ...masks.serverPaths])], exactMaskPaths: masks.serverPaths } })),
    },
  } };
}

/** Qualified credentialed maintenance plus the synchronous boundary path, which retains its unqualified walk. */
async function qualified(booted: ReturnType<typeof boot>, synchronous = false, parentRepository = false) {
  const { brain, serverHome, masks } = booted;
  const stateFile = parentRepository ? join(serverHome, "private-state/ui.db") : dbPath;
  const privateDirectory = join(serverHome, "private-state"), privateFile = join(serverHome, "native-loop.img");
  const nativeDirectory = join(serverHome, "native-private");
  writeFileSync(stateFile, "Penelope's private state");
  if (parentRepository) {
    writeFileSync(join(nativeDirectory, "checkpoint"), "Telemachus's private checkpoint");
    writeFileSync(privateFile, "Telemachus's private backing file");
  }
  const home = booted.result.home, token = join(home, GOOGLE_TOKEN_FILE);
  const standalone = booted.result.standalone, standaloneToken = join(standalone, GOOGLE_TOKEN_FILE);
  writeFileSync(token, "Odysseus's fixture credential", { mode: 0o600 });
  writeFileSync(standaloneToken, "Penelope's fixture credential", { mode: 0o600 });
  const hostHome = statSync(home), hostStandalone = statSync(standalone);
  const events: WorkerPrivateStateEvent[] = [];
  const boundary = createHostBoundary({ brainPath: brain, dbPath: stateFile, home: serverHome,
    nativeMaskPaths: [...masks.paths, ...(parentRepository ? [nativeDirectory, privateFile] : [])], serverMaskPaths: masks.serverPaths, history: () => true, privateStateEvents: event => events.push(event) });
  let startupView: ReturnType<typeof createFixtureWorkerStartupView> | undefined;
  const before = unqualifiedLaunches().count;
  try {
    startupView = createFixtureWorkerStartupView(brain);
    const input = { ...boundary.maintenance, brainPath: brain, startupView,
      credentials: true, network: false, home: serverHome, env: { PATH: "/usr/bin:/bin" }, timeoutMs: watchdogMs(20_000),
      command: [process.execPath, "--no-install", "-e", `
        const fs = require("node:fs");
        const home = ${JSON.stringify(home)}, token = ${JSON.stringify(token)};
        const standalone = ${JSON.stringify(standalone)}, standaloneToken = ${JSON.stringify(standaloneToken)};
        const outcome = (operation, path) => { try { operation(path); return "ok"; } catch (error) { return error.code; } };
        const view = (path, device, inode) => {
          let info = null, entries = null;
          const stat = outcome(path => { info = fs.statSync(path); }, path);
          outcome(path => { entries = fs.readdirSync(path); }, path);
          return { stat, lstat: outcome(fs.lstatSync, path), entries,
            hostInode: info === null ? null : info.dev === device && info.ino === inode };
        };
        const capabilities = Object.fromEntries([...fs.readFileSync("/proc/self/status", "utf8").matchAll(/^(Cap(?:Inh|Prm|Eff|Bnd|Amb)):\\s*(\\w+)$/gm)].map(match => [match[1], match[2]]));
        console.log(JSON.stringify({ complete: "Odysseus reaches Ithaca", capabilities,
          table: fs.readFileSync("/proc/self/mountinfo", "utf8"),
          home: view(home, ${hostHome.dev}, ${hostHome.ino}),
          standalone: view(standalone, ${hostStandalone.dev}, ${hostStandalone.ino}),
          token: { stat: outcome(fs.statSync, token), lstat: outcome(fs.lstatSync, token) },
          standaloneToken: { stat: outcome(fs.statSync, standaloneToken), lstat: outcome(fs.lstatSync, standaloneToken) } }));
      `] };
    let result;
    if (parentRepository) {
      const gitExecutable = Bun.which("git")!;
      const init = gitResult(serverHome, "init", "-q");
      if (init.code !== 0) throw Error(init.stderr);
      // A real scratch query must still find its parent repository and ignore rule.
      writeFileSync(join(serverHome, ".gitignore"), "brain/.brain/scratch/\n");
      const privateInfo = statSync(privateDirectory), nativeInfo = statSync(nativeDirectory);
      const sink = "/opt/odysseus-observation.json", witness = "/opt/odysseus-mask-witness.ts";
      writeFileSync(sink, "");
      const errors = "/opt/odysseus-errors.txt"; writeFileSync(errors, "");
      // Only the fixture observation and error sinks are writable. The Git alias runs
      // inside brainGitSteps' namespace, after its automatic parent bind-back.
      const program = input.command.at(-1)!
        .replace('console.log(JSON.stringify({ complete:', 'fs.writeFileSync(' + JSON.stringify(sink) + ', JSON.stringify({ complete:')
        .replace('table: fs.readFileSync', `scratchExitCode: Bun.spawnSync([${JSON.stringify(gitExecutable)}, "-C", ${JSON.stringify(brain)}, "-c", ${JSON.stringify("safe.directory=" + serverHome)}, "check-ignore", "-q", "--no-index", "--", ".brain/scratch"], { stdout: "pipe", stderr: "pipe" }).exitCode,
          privateDirectory: view(${JSON.stringify(privateDirectory)}, ${privateInfo.dev}, ${privateInfo.ino}),
          nativeDirectory: view(${JSON.stringify(nativeDirectory)}, ${nativeInfo.dev}, ${nativeInfo.ino}),
          privateFile: (() => { try { return fs.readFileSync(${JSON.stringify(privateFile)}, "utf8"); } catch (error) { return error.code; } })(), table: fs.readFileSync`);
      writeFileSync(witness, program);
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const maintenance = { ...boundary.maintenance, startupView, writeFiles: [sink, errors] };
      const exitCode = brainGitSync(brain, ["-c", `alias.ithaca-mask-witness=!${quote(process.execPath)} --no-install --config=/dev/null --no-env-file ${quote(witness)} 2>${quote(errors)}`, "ithaca-mask-witness"], maintenance);
      result = { exitCode, stdout: readFileSync(sink, "utf8"), stderr: readFileSync(errors, "utf8") };
    } else result = synchronous
      ? await boundary.runSync({ argv: input.command, env: input.env, credentials: false, purpose: "Odysseus checks scratch", startupView, timeoutMs: input.timeoutMs })
      : await runMaintenanceWorker(input);
    if (result.exitCode === 0) {
      const payload = JSON.parse(result.stdout);
      const rows = parseMountinfo(payload.table);
      payload.sealed = rows?.some(row => row.point === WORKER_NAMESPACE_SEAL) === true;
      payload.home.fstype = rows?.find(row => row.point === home)?.fstype ?? null;
      payload.standalone.fstype = rows?.find(row => row.point === standalone)?.fstype ?? null;
      delete payload.table;
      result.stdout = JSON.stringify(payload);
    }
    return { ...result, registered: workerPrivateStateProviders(brain).length,
      unqualified: unqualifiedLaunches().count - before, events };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), events };
  } finally { startupView?.cleanup(); boundary.disposePrivateState?.(); }
}

const closed = boot("/opt/odysseus", "/opt/odysseus-server-home"), open = boot("/opt/ithaca", "/opt/ithaca-server-home");

/**
 * #5589 review F2: boot and the launcher judge a barrier by one rule. A
 * directory the worker identity cannot search hides a home only on a
 * filesystem whose kernel enforces its mode bits; `uncreditedAt` declares
 * one directory a FUSE mount without `default_permissions`, where it does
 * not, the rest as the namespace reads them. The planner's answer for the
 * root bind of an agent launch is read the same way, at the place boot left.
 */
const FUSE_SUPER_MAGIC = 0x65735546;
const uncreditedAt = (...directories: string[]): WorkerFilesystemReads => ({
  statfs: path => ({ type: directories.includes(path) ? FUSE_SUPER_MAGIC : statfsSync(path).type }), mountinfo: () => "" });
function rootBindPlan(brain: string, home: string, name: string, reads: WorkerFilesystemReads = {}, workerUid?: number) {
  const dispose = registerWorkerPrivateHomes(brain, { homes: [{ path: home, name }] });
  try { return privateHomeMasks(brain, ["--ro-bind", "/", "/"], { separateIdentity: true, ...(workerUid === undefined ? {} : { workerUid }), ...reads }); }
  catch (error) { return error instanceof WorkerPrivateHomeError ? `refused: ${error.reason}` : String(error); }
  finally { dispose(); }
}

/**
 * #5612 item 49: an access ACL laid on `path` as the kernel stores it
 * (`system.posix_acl_access`): its owner `rwx`, a named user `--x`, its owning
 * group `group` (nothing unless given, #5612 item 88) and others nothing, and
 * a mask of `--x`, so its mode reads 0710. The
 * named user is the only uid the namespace maps (its root, the server): no
 * probe verified the worker identity's uid, so any named user's grant may be
 * its own. The answer is `lsetxattr(2)`'s errno, 0 when it is laid.
 */
function layAccessAcl(path: string, group = 0): number {
  const libc = dlopen("libc.so.6", {
    lsetxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  try {
    const UNDEFINED_ID = 0xffffffff;
    // ACL_USER_OBJ, ACL_USER, ACL_GROUP_OBJ, ACL_MASK, ACL_OTHER: tag, permission, id.
    const entries = [[0x01, 0o7, UNDEFINED_ID], [0x02, 0o1, 0], [0x04, group, UNDEFINED_ID], [0x10, 0o1, UNDEFINED_ID], [0x20, 0, UNDEFINED_ID]] as const;
    const value = Buffer.alloc(4 + entries.length * 8);
    value.writeUInt32LE(2, 0);
    entries.forEach(([tag, perm, id], at) => { value.writeUInt16LE(tag, 4 + at * 8); value.writeUInt16LE(perm, 6 + at * 8); value.writeUInt32LE(id, 8 + at * 8); });
    const laid = libc.symbols.lsetxattr(ptr(Buffer.from(`${path}\0`)), ptr(Buffer.from("system.posix_acl_access\0")), ptr(value), value.length, 0);
    return laid === 0 ? 0 : read.i32(libc.symbols.__errno_location()!, 0);
  } finally { libc.close(); }
}

/**
 * #5612 item 49: runs `body` while the server's shared group, the only group
 * the worker identity keeps, is `gid`. The namespace maps one group, so every
 * directory here is in the process's own; this declares a directory's group
 * another than the shared one, as a host's `staff` group is, where the
 * launcher judges a directory's search by its other bits and its ACL alone.
 */
function withSharedGroup<T>(gid: number, body: () => T): T {
  const own = Object.getOwnPropertyDescriptor(process, "getgid")!;
  Object.defineProperty(process, "getgid", { ...own, value: () => gid });
  try { return body(); } finally { Object.defineProperty(process, "getgid", own); }
}
const penelope = process.argv[2] ? undefined : (() => {
  const brain = "/opt/penelope-brain", serverHome = "/opt/penelope-server-home", reads = uncreditedAt("/opt/penelope");
  const credited = boot("/opt/penelope", serverHome, { brain }), uncredited = boot("/opt/penelope", serverHome, { brain, reads });
  // Odysseus's home behind an uncredited directory that also holds his brain: no mask there is safe to lay.
  const overBrain = boot("/opt/odysseus", "/opt/odysseus-server-home", { reads: uncreditedAt("/opt/odysseus") });
  const home = credited.result.home, name = credited.masks.homes[0]?.name ?? "";
  const overReads = uncreditedAt("/opt/odysseus");
  // #5612: Telemachus's brain lies under an uncredited directory, and his home under a credited one below it, which the launcher's search finds.
  const lowerReads = uncreditedAt("/opt/telemachus"), lowerUncreditedReads = uncreditedAt("/opt/telemachus", "/opt/telemachus/vault");
  const lower = boot("/opt/telemachus/vault", "/opt/telemachus-server-home", { brain: "/opt/telemachus/brain", reads: lowerReads });
  const lowerName = lower.masks.homes[0]?.name ?? "";
  const result = {
    credited: credited.result, uncredited: uncredited.result, overBrain: overBrain.result, lower: lower.result,
    planner: { credited: rootBindPlan(brain, home, name), uncredited: rootBindPlan(brain, home, name, reads),
      // #5612: the root bind that holds Odysseus's home behind the uncredited directory, which boot could not mask.
      overBrain: rootBindPlan(overBrain.brain, overBrain.result.home, overBrain.masks.homes[0]?.name ?? "", overReads),
      // #5612: the root bind that holds Telemachus's home, behind the credited directory, and behind it once that is uncredited too.
      lower: rootBindPlan(lower.brain, lower.result.home, lowerName, lowerReads),
      lowerUncredited: rootBindPlan(lower.brain, lower.result.home, lowerName, lowerUncreditedReads) },
    // The home's check where neither directory is credited: no mask can be laid, as the root bind refuses.
    lowerUncredited: checkGoogleHome(lower.result.home, googleHomeAreas(lower.layout), { mask: lower.masks.home, ...lowerUncreditedReads }),
    // Boot found the barrier credited; it is no longer: the check refuses as the launcher does.
    restated: checkGoogleHome(home, googleHomeAreas(credited.layout), { mask: credited.masks.home, ...reads }),
    // #5612: the same for the directory that also holds the brain, where no mask is safe to lay.
    restatedOverBrain: checkGoogleHome(closed.result.home, googleHomeAreas(closed.layout), { mask: closed.masks.home, ...overReads }),
    acl: aclCase(),
    sharedGroup: sharedGroupAclCase(),
  };
  credited.masks.close(); uncredited.masks.close(); overBrain.masks.close(); lower.masks.close();
  return result;
})();

/**
 * #5612 item 88: Mentor's brain and home lie under one server-owned directory
 * in the server's own shared group, the only group the worker identity keeps,
 * whose mode bits close it at boot: boot leaves the home to the root bind, and
 * a view planned then lays no mask over the home and relies on that directory,
 * held here as the launcher holds a live view's. Then an access ACL grants a
 * named user search while the owning group's own entry keeps none
 * (`group::---`, `mask::--x`): its mode reads 0710, the ACL's mask, yet the
 * shared group may not search it. The launcher's cover and the home's check
 * read that entry, not the mask: the directory still closes the home to the
 * shared group, the root bind lays the home's own mask through it, and the
 * earlier view holds the check refused (`home_barrier_lapsed`) until it ends.
 * Mentor's other directories, each over a home, read 0710 too: the cover
 * widens only to the one whose owning group's entry closes it.
 */
function sharedGroupAclCase() {
  const root = "/opt/mentor", serverHome = "/opt/mentor-server-home";
  const booted = boot(root, serverHome);
  const { brain, layout, masks } = booted, home = booted.result.home;
  const check = () => checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home });
  const dispose = registerWorkerPrivateHomes(brain, { homes: masks.homes });
  // The root bind of an agent launch as the separate identity, with no verified uid: its masks, and what it relies on.
  const plan = () => {
    const barriers: HomeBarrierReliance[] = [];
    const laid = privateHomeMasks(brain, ["--ro-bind", "/", "/"], { separateIdentity: true, barriers });
    return { masks: laid, barriers };
  };
  try {
    const before = plan();
    const release = holdLiveViewBarriers(before.barriers);
    const live = check();
    const laid = layAccessAcl(root);
    const opened = check();
    const rebuilt = plan();
    release();
    const ended = check();
    const { mode, gid } = statSync(root);
    const covers = Object.fromEntries((["closed", "open", "plain"] as const).map((name) => {
      const directory = `/opt/mentor-covers/${name}`;
      const coverLaid = name === "closed" ? layAccessAcl(directory) : name === "open" ? layAccessAcl(directory, 0o1) : 0;
      return [name, { laid: coverLaid, mode: statSync(directory).mode & 0o7777, cover: workerMaskCover(join(directory, "google-home")) }];
    }));
    return { home, unreachable: booted.result.unreachable, masks: booted.result.masks, booted: booted.result.check,
      before: { masks: before.masks, barriers: before.barriers.map(({ barrier }) => barrier) }, live,
      laid, mode: mode & 0o7777, directoryGroupIsShared: gid === process.getgid?.(), opened,
      rebuilt: { masks: rebuilt.masks, barriers: rebuilt.barriers.map(({ barrier }) => barrier) }, ended, covers };
  } finally { dispose(); masks.close(); }
}

/**
 * #5612 item 49: Eurycleia's brain and home lie under one server-owned
 * directory whose group is not the server's shared group and whose mode bits
 * close it to the worker identity, while its access ACL grants a named user
 * search: the launcher's search finds no directory that denies the identity,
 * and the mask widened to that directory would hold the brain. The root bind
 * lays the home's own mask through it; the home's check passes on it where the
 * kernel enforces that ACL, and refuses `home_unverified_acl` where it does not.
 */
function aclCase() {
  const root = "/opt/eurycleia", serverHome = "/opt/eurycleia-server-home", sharedGid = 4242, verifiedUid = 4243;
  const laid = layAccessAcl(root);
  const info = statSync(root);
  return withSharedGroup(sharedGid, () => {
    const reads = uncreditedAt(root);
    const credited = boot(root, serverHome), uncredited = boot(root, serverHome, { reads });
    const home = credited.result.home, name = credited.masks.homes[0]?.name ?? "";
    // The vault denies the identity on a filesystem not credited: the root bind refuses whatever the ACL above it opens.
    const vaultReads = uncreditedAt(join(root, "vault"));
    const vault = boot(join(root, "vault"), serverHome, { brain: credited.brain, reads: vaultReads });
    const result = {
      laid, mode: info.mode & 0o7777, directoryGroupIsShared: info.gid === sharedGid,
      credited: credited.result, uncredited: uncredited.result,
      planner: {
        credited: rootBindPlan(credited.brain, home, name),
        // A probe verified the identity's uid, which the ACL does not name: the kernel keeps it out there.
        creditedVerified: rootBindPlan(credited.brain, home, name, {}, verifiedUid),
        uncredited: rootBindPlan(credited.brain, home, name, reads),
        uncreditedVerified: rootBindPlan(credited.brain, home, name, reads, verifiedUid),
      },
      // Boot saw the directory credited, and it is no longer: the check refuses as the uncredited boot's does.
      restated: checkGoogleHome(home, googleHomeAreas(credited.layout), { mask: credited.masks.home, ...reads }),
      vault: { check: vault.result.check, planner: rootBindPlan(vault.brain, vault.result.home, vault.masks.homes[0]?.name ?? "", vaultReads) },
    };
    credited.masks.close(); uncredited.masks.close(); vault.masks.close();
    return result;
  });
}
/**
 * #5612 item 59: Laertes's brain and home lie under one server-owned
 * directory whose mode bits close it to the worker identity, so boot leaves
 * the home to the root bind, and an agent launch planned then lays no mask
 * over it: its view relies on that directory. A live process holds that
 * view's record as the launcher holds it while its worker runs
 * (`holdLiveViewBarriers`, released when the process exits). Then an access
 * ACL lets the identity search the directory: the root bind of a view
 * planned now lays the home's own mask, and the home's check, which would
 * pass on that mask, refuses `home_barrier_lapsed` while the earlier view
 * lives, passes again while the directory is closed again, and passes once
 * that process ends. Before it ends, another directory takes that one's place,
 * closed as it was and holding what it held (#5612 item 82): what the view
 * walks there is not the node its launch read, so the check refuses again.
 * Read, while closed again, as a node of the same inode on another device,
 * the directory is told from that node by its device alone (#5612 item 85).
 */
async function lapseCase() {
  const root = "/opt/laertes", serverHome = "/opt/laertes-server-home", sharedGid = 4242;
  const shared = <T>(body: () => T) => withSharedGroup(sharedGid, body);
  const booted = shared(() => boot(root, serverHome));
  const { brain, layout, masks } = booted, home = booted.result.home;
  const check = () => shared(() => checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home }));
  const dispose = registerWorkerPrivateHomes(brain, { homes: masks.homes });
  // An agent worker's launch as the separate identity: the plan the launcher builds, and what its view relies on.
  const agent = () => shared(() => {
    const barriers: HomeBarrierReliance[] = [];
    try {
      const argv = workerCommand({ brainPath: brain, command: [process.execPath, "-e", "0"], env: { PATH: "/usr/bin:/bin" },
        sandbox: { brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath], maskPaths: masks.paths } }, undefined, false, barriers);
      return { masked: argv.some((arg, at) => arg === "--tmpfs" && argv[at + 1] === home), barriers };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error), barriers }; }
  });
  try {
    const before = agent();
    // The live worker: a process whose view was built with that plan.
    const worker = Bun.spawn(["/bin/sh", "-c", "read line"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    const release = holdLiveViewBarriers(before.barriers);
    void worker.exited.finally(release);
    const live = check();
    const laid = layAccessAcl(root);
    const opened = check();
    const rebuilt = agent();
    // Closed again by its mode bits, which set the ACL's mask: the earlier view's barrier holds again.
    chmodSync(root, 0o700);
    const closedAgain = check();
    // #5612 item 85: read through the check's own seam, the directory as it is, then as the same inode on another device.
    const { dev } = lstatSync(root);
    const readAs = (device: number): WorkerFilesystemReads => ({ lstat: (path) => (path === root ? { ...lstatSync(path), dev: device } : lstatSync(path)) });
    const sameDevice = shared(() => checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home, ...readAs(dev) }));
    const anotherDevice = shared(() => checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home, ...readAs(dev + 1) }));
    chmodSync(root, 0o710);
    const reopened = check();
    // The same place, owner and mode as when closed again, and the same contents: only the node differs.
    const original = `${root}-original`, { uid, gid } = statSync(root);
    renameSync(root, original);
    mkdirSync(root, { mode: 0o700 });
    chownSync(root, uid, gid);
    chmodSync(root, 0o700);
    for (const name of readdirSync(original)) renameSync(join(original, name), join(root, name));
    const replaced = check();
    worker.kill("SIGKILL");
    await worker.exited;
    const ended = check();
    return { home, laid, unreachable: booted.result.unreachable, masks: booted.result.masks, booted: booted.result.check,
      before, live, opened, rebuilt, closedAgain, sameDevice, anotherDevice, reopened, replaced, ended };
  } finally { dispose(); masks.close(); }
}
const lapse = process.argv[2] === "lapse" ? await lapseCase() : undefined;
const parent = process.argv[2] === "parent" ? boot("/root/odysseus", "/root/odysseus") : undefined;
const launch = parent ? await qualified(parent, false, true) : process.argv[2] && !lapse ? await qualified(process.argv[2] === "open" ? open : closed, process.argv[2] === "sync") : undefined;
// Opened to the worker identity after boot: the home boot left unmasked is reachable now.
chmodSync("/opt/odysseus", 0o755);
const reopened = checkGoogleHome(closed.result.home, googleHomeAreas(closed.layout), { mask: closed.masks.home });
closed.masks.close(); open.masks.close(); parent?.masks.close();
console.log(JSON.stringify({ uid: process.getuid?.(), closed: closed.result, open: open.result, reopened, launch, penelope, lapse }));

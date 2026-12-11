/**
 * #5565: launch plans under a separate worker identity, run by
 * `worker-private-homes.test.ts` in a namespace of its own: `/opt` is a fresh
 * tmpfs outside every host mask (`HOST_MASKS`), and this process is its root
 * (uid 0 maps to the test's own user), so the directories it makes are
 * server-owned and the helper the test made is root-owned. Nothing runs the
 * helper: these are plans only (`workerCommand`). Prints one JSON line.
 *
 * Odysseus keeps his Google home on a shelf inside a keep only the server may
 * search (0700); the shelf and the home itself are open to anyone, the
 * permissive configuration a barrier above the bind would no longer protect.
 * Boot lays no mask for a home the separate identity cannot reach.
 *
 * The keep is also judged as another user's directory (#5565 review F10):
 * there the server runs as uid 4242, so the keep this process (uid 0) made is
 * root's, as a server that is not root sees root's 0700 directory; and a
 * probe verified the worker identity's uid, or none did.
 */
import { spyOn } from "bun:test";
import { dlopen, ptr, read } from "bun:ffi";
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as launcher from "../../src/server/worker-launcher.js";
import { workerCommand, type WorkerLaunch } from "../../src/server/worker-launcher.js";
import { registerWorkerPrivateHomes } from "../../src/server/worker-private-homes.js";

const brain = "/opt/odysseus/brain", keep = "/opt/odysseus/keep", shelf = join(keep, "shelf"), home = join(shelf, "google-home");
for (const [path, mode] of [["/opt/odysseus", 0o755], [brain, 0o755], [keep, 0o700], [shelf, 0o755], [home, 0o755]] as const) {
  mkdirSync(path, { recursive: true }); chmodSync(path, mode);
}
writeFileSync(join(home, "token.enc"), "Odysseus's fixture credential", { mode: 0o644 });

const command = [process.execPath, "--version"], env = { PATH: "/usr/bin:/bin" };
/** A governed agent worker with none of its homes masked, as boot leaves an unreachable one. */
const agent = (): WorkerLaunch => ({ brainPath: brain, command, env,
  sandbox: { brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath], maskPaths: [] } });
/** A credential-free maintenance worker binding `storage` writable, as the separate identity or as the server. */
const maintenance = (storage: string, separateIdentity: boolean): WorkerLaunch => ({ brainPath: brain, command, env,
  maintenance: { network: false, credentials: false, readPaths: [process.execPath], maskPaths: [], writeDirectories: [storage], ...(separateIdentity ? { separateIdentity } : {}) } });

function plan(input: () => WorkerLaunch): { argv: string[] } | { error: string } {
  try { return { argv: workerCommand(input()) }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
}
/** The same launch planned with no home registered, then with Odysseus's home registered. */
function both(input: () => WorkerLaunch) {
  const unregistered = plan(input);
  const dispose = registerWorkerPrivateHomes(brain, { homes: [{ path: home, name: "the Google home BRAIN_UI_GOOGLE_HOME names" }] });
  try { return { unregistered, registered: plan(input) }; } finally { dispose(); }
}

/**
 * The governed agent launch's root bind, with the keep at `mode` owned by
 * another user: this server runs as uid 4242 here. `workerUid` is the uid a
 * probe verified for the worker identity, or none.
 */
function foreignKeep(mode: number, workerUid?: number) {
  const getuid = process.getuid;
  process.getuid = () => 4242;
  const verified = workerUid === undefined ? undefined
    : spyOn(launcher, "verifiedWorkerIdentity").mockReturnValue({ identity: "separate_uid", workerUid });
  chmodSync(keep, mode);
  try { return both(agent); } finally { chmodSync(keep, 0o700); verified?.mockRestore(); process.getuid = getuid; }
}

/**
 * #5612 N1 review F1: an access ACL laid on `path` as the kernel stores it
 * (`system.posix_acl_access`): its owner `rwx`, the namespace's one uid (the
 * server's, standing for the worker identity's verified uid) named with
 * `named`, its owning group `group`, the mask `mask` and others nothing, so
 * its mode's group bits read `mask`. The answer is `lsetxattr(2)`'s errno, 0
 * when it is laid.
 */
function layAcl(path: string, named: number, group: number, mask: number): number {
  const libc = dlopen("libc.so.6", {
    lsetxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  try {
    const none = 0xffffffff;
    // ACL_USER_OBJ, ACL_USER, ACL_GROUP_OBJ, ACL_MASK, ACL_OTHER: tag, permission, id.
    const entries = [[0x01, 0o7, none], [0x02, named, 0], [0x04, group, none], [0x10, mask, none], [0x20, 0, none]] as const;
    const value = Buffer.alloc(4 + entries.length * 8);
    value.writeUInt32LE(2, 0);
    entries.forEach(([tag, perm, id], at) => { value.writeUInt16LE(tag, 4 + at * 8); value.writeUInt16LE(perm, 6 + at * 8); value.writeUInt32LE(id, 8 + at * 8); });
    const laid = libc.symbols.lsetxattr(ptr(Buffer.from(`${path}\0`)), ptr(Buffer.from("system.posix_acl_access\0")), ptr(value), value.length, 0);
    return laid === 0 ? 0 : read.i32(libc.symbols.__errno_location()!, 0);
  } finally { libc.close(); }
}

/**
 * #5612 N1 review F1: Nestor's brain and storeroom lie under one
 * server-owned directory in the server's own group, the only group the
 * worker identity keeps. A credential-free maintenance launch as the
 * separate identity masks the storeroom. The directory's access ACL names
 * the identity's uid: `granted` with search while its owning group's own
 * entry keeps none (`user:<uid>:--x`, `group::---`, `mask::--x`), `denied`
 * the reverse (`user:<uid>:---`, `group::--x`), its mode reading 0710 either
 * way; and `masked` with search under a mask that grants none
 * (`user:<uid>:--x`, `group::---`, `mask::---`), its mode reading 0700. The
 * launch is planned with the identity's uid verified as the one the ACL
 * names, verified as one it does not name (1001), and with none verified.
 */
function nestor(acl: "granted" | "denied" | "masked") {
  const root = `/opt/nestor-${acl}`, brain = join(root, "brain"), storeroom = join(root, "storeroom");
  for (const [path, mode] of [[root, 0o700], [brain, 0o755], [storeroom, 0o700]] as const) { mkdirSync(path, { recursive: true }); chmodSync(path, mode); }
  const laid = acl === "granted" ? layAcl(root, 0o1, 0, 0o1) : acl === "denied" ? layAcl(root, 0, 0o1, 0o1) : layAcl(root, 0o1, 0, 0);
  // A governed agent worker masks the storeroom through the same mounts, as the separate identity; a maintenance
  // launch as the server masks it by the same cover, judged against that identity.
  const launch = (workerUid?: number, as: "separate" | "agent" | "server" = "separate") => {
    const verified = workerUid === undefined ? undefined
      : spyOn(launcher, "verifiedWorkerIdentity").mockReturnValue({ identity: "separate_uid", workerUid });
    try {
      return plan(() => as === "agent"
        ? { brainPath: brain, command, env, sandbox: { brain, profile: "governed", restricted: false, areas: [], scratchAliasesRemoved: [], readPaths: [process.execPath], maskPaths: [storeroom] } }
        : { brainPath: brain, command, env, maintenance: { network: false, credentials: false, readPaths: [process.execPath], maskPaths: [storeroom], ...(as === "separate" ? { separateIdentity: true } : {}) } });
    } finally { verified?.mockRestore(); }
  };
  const { mode, gid } = statSync(root);
  return { root, storeroom, laid, mode: mode & 0o7777, directoryGroupIsShared: gid === process.getgid?.(),
    named: launch(process.getuid?.()), unnamed: launch(1001), unverified: launch(),
    agentNamed: launch(process.getuid?.(), "agent"), agentUnverified: launch(undefined, "agent"),
    serverNamed: launch(process.getuid?.(), "server"), serverUnverified: launch(undefined, "server") };
}

console.log(JSON.stringify({
  uid: process.getuid?.(), keep, shelf, home,
  nestor: { granted: nestor("granted"), denied: nestor("denied"), masked: nestor("masked") },
  agentRoot: both(agent),
  separateShelf: both(() => maintenance(shelf, true)),
  separateKeep: both(() => maintenance(keep, true)),
  serverKeep: both(() => maintenance(keep, false)),
  foreignVerified: foreignKeep(0o700, 1001),
  foreignUnverified: foreignKeep(0o700),
  foreignWorkerOwns: foreignKeep(0o700, 0),
  foreignGroupSearches: foreignKeep(0o710, 1001),
  foreignOthersSearch: foreignKeep(0o701, 1001),
}));

/**
 * #5612 item 69, its native half: a real separate-identity agent worker,
 * launched through `launchAgentWorkerSteps` while a server-owned directory
 * closes the Google home to the worker identity, keeps the view it was built
 * with, which lays no mask over the home. Once an access ACL lets that
 * identity search the directory, the home's check refuses
 * `home_barrier_lapsed` until that worker's end is confirmed, then clears by
 * itself: a launch planned now would lay the home's own mask through the
 * ACL. Its exit confirms that end while its runtime-state and turn-temp
 * handles are still open, so the refusal clears before they close (#5612 G1
 * review T13). The directory is in the server's own group, so the ACL's mask
 * shows as that group's search bit; the launcher and the check read the
 * ACL's own entry for the owning group instead, which keeps none (#5612 item
 * 88). The directory also holds the database's, so the mask the launcher
 * would widen to it is not safe to lay: the check then judges the ACL's
 * passage, not a widened mask boot never laid (`separation`,
 * `packages/ui-server/src/google/home.ts`). Invoked only inside the disposable identity fixture
 * (`identity-broker-qualification.native.ts`, `scripts/prove-worker-identity.ts`).
 */
import { expect } from "bun:test";
import { dlopen, ptr, read } from "bun:ffi";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { launchAgentWorkerAsync, WORKER_STATE } from "../src/server/worker-launcher.js";
import { registerWorkerPrivateHomes } from "../src/server/worker-private-homes.js";
import {
  checkGoogleHome,
  googleHomeAreas,
  googleHostLayout,
  googleWorkerMasks,
} from "../../ui-server/src/google/home.js";

if (
  process.getuid?.() !== 21001 ||
  !existsSync("/usr/local/bin/identity-helper") ||
  process.env.BRAIN_UI_WORKER_IDENTITY_HELPER !== "/usr/local/bin/identity-helper"
) {
  throw Error("LIVE_VIEW_HOLD_QUALIFICATION_REQUIRES_DISPOSABLE_CONTAINER");
}
/** The fixture's worker identity. */
const WORKER_UID = 21002;
const MIB = 1024 * 1024;

/** An access ACL that lets `uid` search `path` (owner rwx, owning group and others nothing): `lsetxattr(2)`'s errno, 0 once laid. */
function grantSearch(path: string, uid: number): number {
  const libc = dlopen("libc.so.6", {
    lsetxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  try {
    const none = 0xffffffff;
    // ACL_USER_OBJ, ACL_USER, ACL_GROUP_OBJ, ACL_MASK, ACL_OTHER: tag, permission, id.
    const entries = [
      [0x01, 0o7, none],
      [0x02, 0o1, uid],
      [0x04, 0, none],
      [0x10, 0o1, none],
      [0x20, 0, none],
    ] as const;
    const value = Buffer.alloc(4 + entries.length * 8);
    value.writeUInt32LE(2, 0);
    entries.forEach(([tag, perm, id], at) => {
      value.writeUInt16LE(tag, 4 + at * 8);
      value.writeUInt16LE(perm, 6 + at * 8);
      value.writeUInt32LE(id, 8 + at * 8);
    });
    const laid = libc.symbols.lsetxattr(
      ptr(Buffer.from(`${path}\0`)),
      ptr(Buffer.from("system.posix_acl_access\0")),
      ptr(value),
      value.length,
      0,
    );
    return laid === 0 ? 0 : read.i32(libc.symbols.__errno_location()!, 0);
  } finally {
    libc.close();
  }
}

// Odysseus's brain beside a harbour the server keeps to itself, the Google home and the database's directory inside it.
const root = mkdtempSync("/identity-fixture/odysseus-live-view-");
chmodSync(root, 0o2775);
const brain = join(root, "brain"),
  harbour = join(root, "harbour"),
  home = join(harbour, "google-home");
mkdirSync(brain, { mode: 0o2775 });
chmodSync(brain, 0o2775);
mkdirSync(home, { recursive: true, mode: 0o700 });
chmodSync(harbour, 0o700);
chmodSync(home, 0o700);
mkdirSync(join(harbour, "state"), { mode: 0o700 });
const layout = googleHostLayout({ brainPath: brain, dbPath: join(harbour, "state", "ui.db") });
const masks = googleWorkerMasks(home, layout, { hold: true });
const dispose = registerWorkerPrivateHomes(brain, { homes: masks.homes });
const check = () => checkGoogleHome(home, googleHomeAreas(layout), { mask: masks.home });
try {
  // Boot left the home to the root bind: the worker identity cannot pass the harbour.
  expect(masks.home.unreachable, "NATIVE_LAPSE_HOME_LEFT_TO_THE_ROOT_BIND_CONTROL").toBe(true);
  expect(check(), "NATIVE_LAPSE_BOOT_CHECK_PASSES_CONTROL").toEqual({ ok: true, path: home });
  // A worker that runs until its input ends: its view, built now, lays no mask over the home.
  const worker = await launchAgentWorkerAsync({
    brainPath: brain,
    sandbox: {
      brain,
      profile: "governed",
      restricted: false,
      areas: [],
      scratchAliasesRemoved: [],
      maskPaths: [...masks.paths],
    },
    stateBytes: MIB,
    turnTempBytes: MIB,
    env: { HOME: WORKER_STATE },
    command: ["/usr/bin/python3", "-I", "-S", "-c", "import sys; sys.stdin.buffer.read()"],
  });
  worker.stdout.resume();
  worker.stderr.resume();
  let exit: number | undefined;
  try {
    expect(check(), "NATIVE_LIVE_VIEW_BEHIND_A_CLOSED_DIRECTORY_PASSES").toEqual({
      ok: true,
      path: home,
    });
    // An access ACL now lets the worker identity search the harbour.
    expect(grantSearch(harbour, WORKER_UID), "NATIVE_LAPSE_ACL_LAID").toBe(0);
    // The ACL's mask entry is what the mode's group bits show, and the harbour is in the server's own group: its mode
    // reads as if that group may search it. `workerMaskCover` and `rootBindAclPassage` read past the mask, to the
    // ACL's own entry for the owning group, which keeps none (#5612 item 88): the harbour still closes the home to
    // the shared group, and only the named worker identity passes it.
    const opened = statSync(harbour);
    expect(
      { group: opened.gid === process.getgid?.(), bits: opened.mode & 0o070 },
      "NATIVE_ACL_MASK_SHOWS_AS_SHARED_GROUP_SEARCH",
    ).toEqual({ group: true, bits: 0o010 });
    expect(check(), "NATIVE_OPENED_DIRECTORY_REFUSES_WHILE_THE_WORKER_RUNS").toMatchObject({
      ok: false,
      reason: "home_barrier_lapsed",
    });
    worker.stdin.end();
    exit = await worker.exited;
    expect(exit, "NATIVE_LAPSE_WORKER_EXITS").toBe(0);
    // Its exit confirmed its end, its handles still open: the hold goes with the end, not with a handle's close.
    expect(check(), "NATIVE_CONFIRMED_EXIT_CLEARS_THE_LAPSE_WHILE_ITS_HANDLES_ARE_OPEN").toEqual({
      ok: true,
      path: home,
    });
  } finally {
    if (exit === undefined) {
      worker.kill("SIGKILL");
      await worker.exited.catch(() => {});
    }
    await worker.state?.closeAsync();
    await worker.turnTemp?.closeAsync();
  }
  // Nothing relies on the harbour: the root bind lays the home's own mask through the ACL.
  expect(check(), "NATIVE_ENDED_WORKER_CLEARS_THE_LAPSE").toEqual({ ok: true, path: home });
  console.log(JSON.stringify({ liveViewBarrierHold: "pass", workerUid: WORKER_UID }));
} finally {
  dispose();
  masks.close();
  rmSync(root, { recursive: true, force: true });
}

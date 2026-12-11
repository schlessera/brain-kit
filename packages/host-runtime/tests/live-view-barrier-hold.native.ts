/**
 * #5612 item 69, its native half: a real separate-identity agent worker,
 * launched through `launchAgentWorkerSteps` while a server-owned directory
 * closes the Google home to the worker identity, keeps the view it was built
 * with, which lays no mask over the home. Once an access ACL lets that
 * identity search the directory, the home's check refuses while the worker
 * runs and after its end: the ACL's mask shows as the server group's search
 * bit, so the directory reads as open and the home as unmasked (`home_moved`)
 * until a restart. The lapse that clears by itself once the worker ends
 * (`home_barrier_lapsed`) cannot be reached for a directory in the server's
 * own group, which is #5612 item 88. Invoked only inside the disposable identity fixture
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

// Odysseus's brain beside a harbour the server keeps to itself, the Google home inside it.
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
mkdirSync(join(root, "state"), { mode: 0o700 });
const layout = googleHostLayout({ brainPath: brain, dbPath: join(root, "state", "ui.db") });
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
    // The ACL's mask entry is what the mode's group bits show, and the harbour is in the server's own group: read by
    // its mode bits, as `workerMaskCover` and `rootBindAclPassage` read a directory, the shared group may now search
    // it. So the home has no closed directory above it and no mask over it: the check refuses `home_moved`, not the
    // lapse that clears by itself, and keeps refusing until a restart (#5612 item 88).
    const opened = statSync(harbour);
    expect(
      { group: opened.gid === process.getgid?.(), bits: opened.mode & 0o070 },
      "NATIVE_ACL_MASK_SHOWS_AS_SHARED_GROUP_SEARCH",
    ).toEqual({ group: true, bits: 0o010 });
    expect(check(), "NATIVE_OPENED_DIRECTORY_REFUSES_WHILE_THE_WORKER_RUNS").toMatchObject({
      ok: false,
      reason: "home_moved",
    });
    worker.stdin.end();
    exit = await worker.exited;
    expect(exit, "NATIVE_LAPSE_WORKER_EXITS").toBe(0);
    // Its end confirmed, the check still refuses: nothing masks the home until a restart lays the views again.
    expect(check(), "NATIVE_CONFIRMED_EXIT_KEEPS_THE_REFUSAL").toMatchObject({
      ok: false,
      reason: "home_moved",
    });
  } finally {
    if (exit === undefined) {
      worker.kill("SIGKILL");
      await worker.exited.catch(() => {});
    }
    await worker.state?.closeAsync();
    await worker.turnTemp?.closeAsync();
  }
  // Its handles closed, the home is still unmasked behind a directory the shared group may search: still refused.
  expect(check(), "NATIVE_ENDED_WORKER_KEEPS_THE_REFUSAL").toMatchObject({
    ok: false,
    reason: "home_moved",
  });
  console.log(JSON.stringify({ liveViewBarrierHold: "pass", workerUid: WORKER_UID }));
} finally {
  dispose();
  masks.close();
  rmSync(root, { recursive: true, force: true });
}

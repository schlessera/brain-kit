import { expect, mock, spyOn, test } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as attachmentSweep from "../src/attachments/sweep.js";
import { httpContractApp } from "./helpers/http-contract-app.js";
import {
  createNativeBrainManagerClient,
  prepareNativeWorkerStartupView,
} from "@schlessera/brain-host-runtime/internal";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";

test("a new explicit fixture restores native acquisition after another suite restores all spies", async () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-fixture-restore-"));
  writeFileSync(join(brain, "raft.txt"), "Odysseus fixture input");
  const first = createNativeAppFixture(brain);
  let second: ReturnType<typeof createNativeAppFixture> | undefined;
  try {
    mock.restore();
    second = createNativeAppFixture(brain);
    const view = await prepareNativeWorkerStartupView(
      brain,
      createNativeBrainManagerClient(second.nativeBrain),
    );
    try {
      expect(
        await Bun.file(join(view.root, "raft.txt")).text(),
        "EXPLICIT_NATIVE_FIXTURE_REINSTALLED_AFTER_GLOBAL_RESTORE",
      ).toBe("Odysseus fixture input");
    } finally {
      await view.cleanup();
    }
  } finally {
    await second?.close();
    await first.close();
    rmSync(brain, { recursive: true, force: true });
  }
});

/** Every identity the copied startup view checks at commit, keyed by relative path. */
function copiedInputStamps(root: string, prefix = ""): Record<string, unknown> {
  const info = lstatSync(join(root, prefix));
  const stamps: Record<string, unknown> = {
    [prefix || "."]: [info.ino, info.size, info.mtimeMs, info.ctimeMs],
  };
  if (info.isDirectory())
    for (const name of readdirSync(join(root, prefix)).sort())
      Object.assign(stamps, copiedInputStamps(root, prefix ? `${prefix}/${name}` : name));
  return stamps;
}

// The copied view is no atomic snapshot: a boot writer still running when a
// request copies the brain fails that request with "startup input changed
// while copying" (#6044). Boot attachment reconciliation runs unawaited; held
// here past the handoff, as a loaded runner can delay it, it must not write.
test("boot attachment reconciliation settling after the app is handed over leaves its copied input unchanged", async () => {
  const reconcile = attachmentSweep.reconcileAttachments;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let settled: ReturnType<typeof reconcile> | undefined;
  const spy = spyOn(attachmentSweep, "reconcileAttachments").mockImplementation(
    (...args) => (settled = held.then(() => reconcile(...args))),
  );
  let t: Awaited<ReturnType<typeof httpContractApp>> | undefined;
  try {
    t = await httpContractApp();
    expect(settled, "BOOT_ATTACHMENT_RECONCILIATION_HELD").toBeDefined();
    const before = copiedInputStamps(t.brainPath);
    release();
    await settled;
    expect(copiedInputStamps(t.brainPath), "BOOT_RECONCILIATION_WROTE_COPIED_INPUT").toEqual(
      before,
    );
  } finally {
    release();
    spy.mockRestore();
    await t?.close();
  }
});

// Turn hosts take the broker without booting an app; their outside-boundary
// manifests must see no fixture write (#6044 regressed them once).
test("the native broker fixture alone leaves its brain unchanged", async () => {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-fixture-broker-"));
  writeFileSync(join(brain, "raft.txt"), "Odysseus fixture input");
  try {
    const before = copiedInputStamps(brain);
    const native = createNativeAppFixture(brain);
    await native.close();
    expect(copiedInputStamps(brain), "NATIVE_BROKER_FIXTURE_WROTE_BRAIN").toEqual(before);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});

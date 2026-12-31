/** The private-ledger fixture against real holders that are slow, silent, stuck or dead (#6808). */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type HolderFault, privateMaintenanceTest } from "./helpers/private-maintenance-test";

/** The error of a fixture whose holder fails. The named case must never have run. */
async function refusal(name: string, fault: HolderFault) {
  let entered = false;
  try {
    entered = !(await privateMaintenanceTest(import.meta.path, name, 45_000, fault));
  } catch (error) {
    return String(error);
  }
  throw new Error(entered ? "the case ran without a reservation" : "the fixture passed");
}

const slow = "a holder slower to start than five seconds still holds the foreign reservation";
test(
  slow,
  async () => {
    // Longer than SQLite's own five-second lock wait, which the receipt bound once equalled.
    const fault: HolderFault = { phase: "started", action: "delay", ms: 5_500 };
    if (await privateMaintenanceTest(import.meta.path, slow, 45_000, fault)) return;
    // Here the private ledger is mounted; the holder's own is its sibling.
    const { ledger } = JSON.parse(process.env.BRAIN_TEST_PRIVATE_MAINTENANCE!) as {
      ledger: string;
    };
    const db = new Database(`${ledger}/../foreign/reservations.db`, { readonly: true });
    try {
      expect(db.query("SELECT id FROM reservations").all()).toHaveLength(1);
    } finally {
      db.close();
    }
  },
  45_000,
);

const mute = "a holder that never acknowledges its reservation fails by that name and is released";
test(
  mute,
  async () => {
    const message = await refusal(mute, { phase: "reserved", action: "mute", receiptMs: 500 });
    expect(message).toContain('"phase":"maintenance holder reserved"');
    expect(message).toContain('"exitStatus":null');
    expect(message).toContain("did not report its phase within");
    // It released on request: no join failure, no row and so no retained root.
    expect(message).not.toContain("FOREIGN_MAINTENANCE_HOLDER_RELEASED_AND_JOINED");
    expect(message).not.toContain("Unreleased owned maintenance state");
  },
  45_000,
);

const wedged = "a holder stuck in startup fails by that name, is killed and joined";
test(
  wedged,
  async () => {
    const message = await refusal(wedged, {
      phase: "started",
      action: "wedge",
      receiptMs: 500,
      joinMs: 500,
    });
    expect(message).toContain('"phase":"maintenance holder started"');
    expect(message).toContain("did not report its phase within");
    // The join failure is reported beside the receipt failure, not instead of it.
    expect(message).toContain("FOREIGN_MAINTENANCE_HOLDER_RELEASED_AND_JOINED");
    expect(message).not.toContain("Unreleased owned maintenance state");
  },
  45_000,
);

const dead = "a holder that dies in startup reports its exit instead of a timeout";
test(
  dead,
  async () => {
    const message = await refusal(dead, { phase: "started", action: "exit", code: 23 });
    expect(message).toContain('"phase":"maintenance holder started"');
    expect(message).toContain('"exitStatus":23');
    expect(message).toContain("exited before its receipt");
    expect(message).not.toContain("did not report its phase within");
  },
  45_000,
);

const hung = "a private case that never ends is reported with its output inside the caller's cap";
const CAP_MS = 15_000;
test(
  hung,
  async () => {
    const fixture = (fault?: HolderFault) =>
      privateMaintenanceTest(import.meta.path, hung, CAP_MS, fault);
    if (process.env.BRAIN_TEST_PRIVATE_MAINTENANCE) {
      expect(await fixture()).toBe(false);
      console.log("the private case waits for ever");
      await new Promise(() => {});
    }
    const report = (fault?: HolderFault) => fixture(fault).then(() => "the fixture passed", String);
    // The second holder releases its reservation but never exits.
    const [plain, stuck] = await Promise.all([
      report(),
      report({ phase: "released", action: "wedge" }),
    ]);
    for (const message of [plain, stuck]) {
      expect(message).toContain("the private case waits for ever");
      expect(message).toContain("OWNED_MAINTENANCE_HOLDER_STILL_RESERVED");
      expect(message).toContain("PRIVATE_MAINTENANCE_CASE_DEADLINE");
      expect(message).not.toContain("Unreleased owned maintenance state");
    }
    expect(plain).toContain("OWNED_MAINTENANCE_HOLDER_RELEASED_AND_JOINED");
    expect(plain).not.toContain("FOREIGN_MAINTENANCE_HOLDER_RELEASED_AND_JOINED");
    expect(stuck).toContain("FOREIGN_MAINTENANCE_HOLDER_RELEASED_AND_JOINED");
  },
  CAP_MS,
);

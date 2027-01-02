/** Re-execute a real test with an owned default maintenance ledger, preserving /tmp and the caller's UID. */
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  INVOCATION_DRAIN_CAP_MS,
  invocationChild,
} from "../../../../scripts/test-invocation-child.js";
import { reserveMaintenanceTemp } from "../../../host-runtime/src/server/maintenance-temp-budget.js";
import {
  RECEIPT_TIMEOUT_MS,
  ledgerChildLine,
  ledgerChildStderr,
} from "../../../host-runtime/tests/maintenance-temp-ledger-protocol.js";
import { deadlineFactor, watchdogMs } from "../../../../scripts/test-deadlines.js";

const ROOT = resolve(import.meta.dir, "../../../..");
const ENV = "BRAIN_TEST_PRIVATE_MAINTENANCE";
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LIMITS = { allowanceBytes: 268435456, budgetBytes: 268435456 };
const defaultLedger = () => `/tmp/brain-maintenance-budget-${process.getuid!()}`;
// A failure must be reported before the caller's own cap, so each layer ends
// early enough for the one around it to finish. Stopping an invocation takes
// one second to escalate to SIGKILL, then up to its drain cap.
const STOP_MS = 1_000 + INVOCATION_DRAIN_CAP_MS;
/** Left after a stopped private run to join the holder and report. */
const JOIN_RESERVE_MS = 1_500;
/** Left after a stop or a kill to read ledgers and write the report. */
const REPORT_MS = 500;
/** What the reservation holder reports, one line each and in this order. */
type HolderPhase = "started" | "reserved" | "released";
/**
 * Test-only control of the reservation holder: before it reports `phase` it
 * waits `ms`, exits with `code`, stops for good (`wedge`), or stays silent but
 * still releases when asked (`mute`). `receiptMs` shortens the wait for that
 * phase alone, and `joinMs` the wait for a holder that ignores its release.
 */
export type HolderFault = { phase: HolderPhase; receiptMs?: number; joinMs?: number } & (
  | { action: "delay"; ms: number }
  | { action: "exit"; code: number }
  | { action: "wedge" | "mute" }
);
const inode = (path: string) => {
  const info = statSync(path);
  return [info.dev, info.ino];
};
const namespace = (ledger: string, ...command: string[]) => [
  "unshare",
  "--user",
  "--map-current-user",
  "--keep-caps",
  "--mount",
  "bash",
  join(ROOT, "scripts/unit-worker-entry.sh"),
  ledger,
  ...command,
];

async function run(command: string[], timeoutMs: number, env = process.env) {
  const child = invocationChild(command, { cwd: ROOT, env });
  const stdout = new Response(child.stdout).text(),
    stderr = new Response(child.stderr).text();
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void child.stop("SIGTERM");
  }, timeoutMs);
  try {
    await child.ready;
    const [code, out, err] = await Promise.all([child.exited, stdout, stderr]);
    return { code, out, err, timedOut };
  } finally {
    clearTimeout(deadline);
    await child.stop("SIGTERM");
    await child.finish();
    await Promise.allSettled([stdout, stderr]);
  }
}

/** Return true in the outer test; false only in its acknowledged private child. */
export async function privateMaintenanceTest(
  file: string,
  name: string,
  timeoutMs = 30_000,
  fault?: HolderFault,
): Promise<boolean> {
  const selected = process.env[ENV]
    ? (JSON.parse(process.env[ENV]!) as { file: string; name: string; ledger: string })
    : undefined;
  if (selected?.file === file && selected.name === name) {
    assert.deepEqual(
      inode(defaultLedger()),
      inode(selected.ledger),
      "MAINTENANCE_TEST_USES_ITS_OWN_LEDGER",
    );
    return false;
  }
  const root = mkdtempSync("/var/tmp/odysseus-maintenance-test-");
  const ledger = join(root, "foreign"),
    privateLedger = join(root, "private");
  for (const path of [ledger, privateLedger]) mkdirSync(path, { mode: 0o700 });
  // The runner scales the caller's own cap under a loaded run, so the budget
  // here scales with it, once. The holder receives the scaled number.
  const budgetMs = watchdogMs(timeoutMs);
  const outerMs = watchdogMs(timeoutMs - STOP_MS - REPORT_MS);
  const failures: unknown[] = [];
  try {
    const { code, out, err, timedOut } = await run(
      namespace(
        ledger,
        process.execPath,
        "--preload",
        join(ROOT, "scripts/test-network-child-preload.ts"),
        import.meta.path,
        "--hold",
        file,
        name,
        privateLedger,
        String(budgetMs),
        String(Date.now() + outerMs),
        JSON.stringify(fault ?? null),
      ),
      outerMs,
    );
    assert.equal(
      code,
      0,
      `PRIVATE_MAINTENANCE_TEST_COMPLETES: ${name}${timedOut ? ` (stopped after ${outerMs} ms)` : ""}\n${out}\n${err}`,
    );
    assert.match(err, /\b1 pass\b/, "PRIVATE_MAINTENANCE_CHILD_EXECUTED_THE_NAMED_TEST");
  } catch (error) {
    failures.push(error);
  }
  try {
    // A failed/aborted child must release its own reservations too. Retain
    // evidence and fail cleanup rather than deleting any unconfirmed state.
    for (const directory of [ledger, privateLedger]) {
      const file = join(directory, "reservations.db");
      if (!existsSync(file)) continue;
      const db = new Database(file, { readonly: true });
      try {
        assert.deepEqual(
          db.query("SELECT id FROM reservations").all(),
          [],
          `Unreleased owned maintenance state retained at ${root}`,
        );
      } finally {
        db.close();
      }
    }
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join("\n"));
  if (failures.length) throw failures[0];
  return true;
}

if (import.meta.main && process.argv[2] === "--reserve") {
  const fault = JSON.parse(process.argv[3]!) as HolderFault | null;
  const report = async (phase: HolderPhase, fields = {}) => {
    if (fault?.phase === phase) {
      if (fault.action === "delay") await Bun.sleep(fault.ms);
      if (fault.action === "exit") process.exit(fault.code);
      if (fault.action === "mute") return;
      if (fault.action === "wedge") for (;;) await Bun.sleep(1_000);
    }
    console.log(JSON.stringify({ phase, ...fields }));
  };
  await report("started");
  const reservation = reserveMaintenanceTemp(LIMITS);
  const input = Bun.stdin.stream().getReader();
  const stop = () => {
    void input.cancel().catch(() => {});
  };
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, stop);
  try {
    await report("reserved", { admitted: true, id: reservation.id, pid: process.pid });
    while (!(await input.read()).done) {
      /* Parent lifetime pipe; EOF or cancellation releases only this reservation. */
    }
  } finally {
    try {
      await input.cancel();
      input.releaseLock();
      reservation.release();
    } finally {
      for (const signal of signals) process.off(signal, stop);
    }
  }
  await report("released");
}

if (import.meta.main && process.argv[2] === "--hold") {
  const [file, name, ledger, timeout, until, control] = process.argv.slice(3) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const fault = JSON.parse(control) as HolderFault | null;
  const begun = performance.now();
  const elapsed = () => Math.round(performance.now() - begun);
  const holder = Bun.spawn([process.execPath, import.meta.path, "--reserve", control], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // One bound covers startup and reservation together. Each is read, and fails, by its own name.
  const outerUntil = Number(until);
  const privateUntil = outerUntil - watchdogMs(STOP_MS + JOIN_RESERVE_MS);
  const phase = async (expected: HolderPhase) => {
    const left =
      (fault?.phase === expected ? fault.receiptMs : undefined) ??
      Math.max(
        1,
        Math.min(
          RECEIPT_TIMEOUT_MS - elapsed() / deadlineFactor(),
          (privateUntil - Date.now()) / deadlineFactor(),
        ),
      );
    const line = await ledgerChildLine(holder, `maintenance holder ${expected}`, undefined, left);
    const receipt = JSON.parse(line) as {
      phase: string;
      admitted: boolean;
      id: string;
      pid: number;
    };
    assert.equal(receipt.phase, expected, "MAINTENANCE_HOLDER_PHASES_IN_ORDER");
    return receipt;
  };
  let db: Database | undefined;
  const failures: unknown[] = [];
  try {
    await phase("started");
    const startedMs = elapsed();
    const receipt = await phase("reserved");
    console.log(
      "OWNED_MAINTENANCE_HOLDER_PHASES",
      JSON.stringify({ startedMs, reservedMs: elapsed() }),
    );
    assert.equal(receipt.admitted, true, "FOREIGN_MAINTENANCE_HOLDER_ACKNOWLEDGED");
    db = new Database(join(defaultLedger(), "reservations.db"));
    const held = () => {
      assert.equal(holder.exitCode, null, "FOREIGN_MAINTENANCE_HOLDER_STILL_LIVE");
      process.kill(receipt.pid, 0);
      assert.deepEqual(
        db!.query("SELECT bytes,released FROM reservations WHERE id=?").get(receipt.id),
        { bytes: LIMITS.allowanceBytes, released: 0 },
        "FOREIGN_MAINTENANCE_RESERVATION_STILL_HELD",
      );
    };
    held();
    const parent = statSync(defaultLedger());
    console.log(
      "OWNED_MAINTENANCE_HOLDER_ACK",
      JSON.stringify({
        directory: defaultLedger(),
        uid: process.getuid!(),
        gid: process.getgid!(),
        groups: process.getgroups!(),
        parent: { uid: parent.uid, gid: parent.gid, mode: parent.mode & 0o777 },
        row: db.query("SELECT * FROM reservations WHERE id=?").get(receipt.id),
      }),
    );
    assert.throws(
      () => reserveMaintenanceTemp(LIMITS),
      { errorClass: "worker_state_busy" },
      "SAME_DOMAIN_MAINTENANCE_STILL_REFUSES",
    );
    assert.notDeepEqual(
      inode(defaultLedger()),
      inode(ledger),
      "FOREIGN_AND_TEST_LEDGERS_ARE_DISTINCT",
    );
    // Invoke the normal test wrapper directly: Bun's run builtin closes the
    // lease FD, and a nested user namespace cannot read its outer owner's FD.
    // What a slow holder used is gone from the caller's budget. This deadline
    // still leaves time to stop the run, join the holder and report both.
    const privateMs = Math.max(1, privateUntil - Date.now());
    const result = await run(
      namespace(
        ledger,
        process.execPath,
        join(ROOT, "scripts/test.ts"),
        "--timeout",
        timeout,
        // The private run is a separate invocation: explicit caps in the case
        // scale only if it loads the preload of a loaded run too.
        ...(deadlineFactor() > 1
          ? [`--preload=${join(ROOT, "scripts/test-deadline-preload.ts")}`]
          : []),
        file,
        "-t",
        `${escape(name)}$`,
      ),
      privateMs,
      { ...process.env, [ENV]: JSON.stringify({ file, name, ledger }) },
    );
    process.stdout.write(result.out);
    process.stderr.write(result.err);
    held();
    console.log("OWNED_MAINTENANCE_HOLDER_STILL_RESERVED");
    assert.ok(!result.timedOut, `PRIVATE_MAINTENANCE_CASE_DEADLINE: stopped after ${privateMs} ms`);
    assert.equal(result.code, 0, "ISOLATED_TEST_PASSES_WHILE_FOREIGN_RESERVATION_IS_LIVE");
  } catch (error) {
    failures.push(error);
  }
  // Release and join on every path. A cleanup failure is reported beside the
  // failure that led to it, never instead of it.
  try {
    const joining = performance.now();
    holder.stdin.end();
    // Five seconds, or what the caller's budget still leaves for a report.
    const graceMs = Math.min(
      watchdogMs(fault?.joinMs ?? 5_000),
      Math.max(1, outerUntil - watchdogMs(REPORT_MS) - Date.now()),
    );
    const deadline = setTimeout(() => holder.kill("SIGKILL"), graceMs);
    try {
      const code = await holder.exited;
      assert.equal(
        code,
        0,
        `FOREIGN_MAINTENANCE_HOLDER_RELEASED_AND_JOINED: ${await ledgerChildStderr(holder)}`,
      );
      if (db)
        assert.deepEqual(
          db.query("SELECT id FROM reservations").all(),
          [],
          "OWNED_MAINTENANCE_RESERVATIONS_DRAINED",
        );
      console.log(
        "OWNED_MAINTENANCE_HOLDER_RELEASED_AND_JOINED",
        JSON.stringify({ joinMs: Math.round(performance.now() - joining) }),
      );
    } finally {
      clearTimeout(deadline);
      try {
        for await (const _chunk of holder.stdout) {
          /* Drain the receipt stream after its last acknowledged line. */
        }
        await ledgerChildStderr(holder);
      } finally {
        db?.close();
      }
    }
  } catch (error) {
    failures.push(error);
  }
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
}

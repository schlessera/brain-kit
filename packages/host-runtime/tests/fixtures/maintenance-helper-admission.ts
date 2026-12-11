/** Isolated adapter error injection; actual helper authority is qualified natively. */
import { expect, mock } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import * as launcher from "../../src/server/worker-launcher.js";
import * as identity from "../../src/server/worker-identity.js";
import * as views from "../../src/server/worker-startup-view.js";
import * as reconcilers from "../../src/server/cleanup-reconciler.js";
const root = mkdtempSync("/tmp/odysseus-maintenance-adapter-"), brain = join(root, "brain"), state = join(root, "state");
mkdirSync(brain); mkdirSync(state);
const mode = process.argv[2], implicit = process.argv[3] === "implicit";
/** #5612 item 70: a refusal that brings the launcher's retryable close, refused once, then confirmed, the launch's view released only then. */
const retried = mode === "setup-retried" || mode === "exit-retried";
let refs = 1, originalReleased = false, closes = 0;
const storage = { root: brain, retain() { refs++; }, release() { refs--; } };
const view = { brain, root: brain, storage, cleanup() { if (!originalReleased) { originalReleased = true; storage.release(); } } };
/** The process's reconciler, its retries run by hand. */
const retries: Array<() => void> = [];
const reconciler = reconcilers.createCleanupReconciler({ schedule: (run) => { retries.push(run); return () => {}; }, log() {} });
const retry = async () => { for (const run of retries.splice(0)) run(); await Bun.sleep(0); await Bun.sleep(0); };
const refusal = (input: launcher.WorkerLaunch) => new identity.WorkerIdentityCleanupError("worker_identity_cleanup_unconfirmed: Ithaca's supervisor did not answer", async () => {
  if (++closes === 1) throw new identity.WorkerIdentityCleanupError("worker_identity_cleanup_unconfirmed: Ithaca's supervisor still did not answer");
  await input.startupView!.cleanup();
});
mock.module("../../src/server/worker-identity.js", () => ({ ...identity, workerIdentityHelper: () => "/fixture-only-helper" }));
mock.module("../../src/server/worker-startup-view.js", () => ({ ...views, createWorkerStartupView: () => view }));
mock.module("../../src/server/cleanup-reconciler.js", () => ({ ...reconcilers, processCleanupReconciler: () => reconciler }));
mock.module("../../src/server/worker-launcher.js", () => ({ ...launcher, *launchAgentWorkerSteps(input: launcher.WorkerLaunch) {
  if (mode === "unconfirmed") throw new identity.WorkerIdentityCleanupError("fixture cleanup unconfirmed");
  if (mode === "setup-retried") throw refusal(input);
  if (mode === "ordinary") throw Error("fixture confirmed refusal");
  const stdout = new PassThrough(), stderr = new PassThrough(); stdout.end(); stderr.end();
  return { stdin: new PassThrough(), stdout, stderr, pid: process.pid, kill() {},
    exited: mode === "exit-retried" ? Promise.reject(refusal(input)) : Promise.resolve(input.startupView!.cleanup()).then(() => 0) };
} }));
try {
  const { launchMaintenanceWorker } = await import("../../src/server/maintenance-worker.js");
  let refusal: unknown;
  try {
    const worker = launchMaintenanceWorker({ brainPath: brain, ...(implicit ? {} : { startupView: view }), command: ["/bin/true"],
      env: { PATH: "/usr/bin:/bin" }, credentials: false, tempLimits: { allowanceBytes: 4096, budgetBytes: 4096 },
      tempDomain: { statePath: join(state, "ui.db") } });
    await Promise.all([worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text()]);
  } catch (error) { refusal = error; }
  await Bun.sleep(0);
  const ledger = readdirSync(state).find(name => name.endsWith(".db"))!;
  const db = new Database(join(state, ledger));
  const rows = () => db.query("SELECT released FROM reservations").all();
  try {
    if (mode === "unconfirmed") {
      expect(identity.workerCleanupUnconfirmed(refusal), "RECOGNIZED_UNCONFIRMED_MAINTENANCE_CLEANUP").toBe(true);
      expect(rows(), "UNCONFIRMED_MAINTENANCE_RETAINS_ADMISSION").toEqual([{ released: 0 }]);
      expect(refs, "UNCONFIRMED_MAINTENANCE_RETAINS_REFERENCES").toBe(2);
    } else if (retried) {
      expect(identity.workerCleanupUnconfirmed(refusal), "RETRIED_MAINTENANCE_REFUSAL_UNCONFIRMED_CONTROL").toBe(true);
      // The helper's owner hands the refusal's close to the process's reconciler: nothing else retries it.
      expect(reconciler.held, "UNCONFIRMED_MAINTENANCE_CLEANUP_HANDED_TO_THE_RECONCILER").toBe(1);
      expect(rows(), "UNCONFIRMED_MAINTENANCE_RETAINS_ADMISSION_UNTIL_ITS_RETRY").toEqual([{ released: 0 }]);
      expect(refs, "UNCONFIRMED_MAINTENANCE_RETAINS_REFERENCES_UNTIL_ITS_RETRY").toBe(2);
      await retry();
      expect({ closes, held: reconciler.held }, "REFUSED_MAINTENANCE_RETRY_STAYS_HELD").toEqual({ closes: 1, held: 1 });
      expect(rows(), "REFUSED_MAINTENANCE_RETRY_KEEPS_ADMISSION").toEqual([{ released: 0 }]);
      expect(refs, "REFUSED_MAINTENANCE_RETRY_KEEPS_REFERENCES").toBe(2);
      await retry();
      expect({ closes, held: reconciler.held }, "CONFIRMED_MAINTENANCE_RETRY_IS_DONE").toEqual({ closes: 2, held: 0 });
      expect(rows(), "CONFIRMED_MAINTENANCE_RETRY_RELEASES_ADMISSION").toEqual([]);
      expect(refs, "CONFIRMED_MAINTENANCE_RETRY_RELEASES_ONLY_OWNED_REFERENCES").toBe(implicit ? 0 : 1);
    } else {
      expect(rows(), "CONFIRMED_MAINTENANCE_RELEASES_ADMISSION").toEqual([]);
      expect(refs, "CONFIRMED_MAINTENANCE_RELEASES_ONLY_OWNED_REFERENCES").toBe(implicit ? 0 : 1);
      if (mode === "success") expect(refusal, "MAINTENANCE_ADAPTER_SUCCESS").toBeUndefined();
      else expect(refusal, "MAINTENANCE_ADAPTER_CONFIRMED_REFUSAL").toBeDefined();
    }
  } finally { db.close(); }
  console.log(JSON.stringify({ mode, implicit, result: "pass" }));
} finally { reconciler.close(); mock.restore(); rmSync(root, { recursive: true, force: true }); }

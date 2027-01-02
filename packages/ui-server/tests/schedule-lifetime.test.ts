/**
 * Who waits for a schedule service's work (#2479). A pass reads a definition
 * file and then queries the database, so an owner that closed the database in
 * between made the pass fail with `Cannot use a closed database`. Each case
 * holds the real file operation at that point, starts the owned teardown while
 * it is held, and only then lets it go.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import * as files from "../src/schedules/files.js";
import {
  cronDefinition,
  scheduleFixture,
  type ScheduleFixture,
} from "./helpers/schedule-fixture.js";
import { scheduleRuntime, succeed } from "./helpers/schedule-runtime.js";

let fixture: ScheduleFixture | undefined;
const restores: Array<() => void> = [];
afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) restore();
  await fixture?.close();
  fixture = undefined;
});

async function propose(f: ScheduleFixture, key: string) {
  const service = f.service();
  const { proposal } = await service.propose(f.owner, { key, definition: cronDefinition() });
  await service.approve(f.owner, proposal.id, {
    fingerprint: proposal.fingerprint,
    decision: "approve",
  });
  return proposal;
}
/** An approved, published schedule whose definition file is gone. */
async function lostDefinition(f: ScheduleFixture) {
  const proposal = await propose(f, "ithaca-lost");
  const { task } = await f.service().publish(f.owner, { proposalId: proposal.id });
  unlinkSync(join(f.root, "context/scheduled-tasks/definitions", `${task.id}.md`));
  return task.id;
}
const stateOf = (f: ScheduleFixture, id: string) =>
  f.db.query("SELECT state, blocked_reason FROM schedule_tasks WHERE id = ?").get(id);

/** Services made from now on finish one real file operation and then wait for `release`. */
function hold(operation: "readActive" | "publish") {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const create = files.createScheduleFiles;
  const spy = spyOn(files, "createScheduleFiles").mockImplementation((root) => {
    const real = create(root);
    const held = async (...args: [string, string]) => {
      const result = await (real[operation] as (...input: unknown[]) => Promise<unknown>)(...args);
      reached.resolve();
      await gate.promise;
      return result;
    };
    return { ...real, [operation]: held } as files.ScheduleFiles;
  });
  restores.push(() => {
    gate.resolve();
    spy.mockRestore();
  });
  return { reached: reached.promise, release: () => gate.resolve() };
}
/** How a promise ended, in the order everything watched here ended. */
function watch(order: string[]) {
  return (name: string, work: Promise<unknown>) =>
    work.then(
      () => order.push(name),
      (error: Error) => order.push(`${name}: ${error.message}`),
    );
}

test("teardown waits for a boot pass held between its read and its write", async () => {
  const f = (fixture = scheduleFixture());
  await lostDefinition(f);
  const held = hold("readActive");
  const service = f.service();
  const order: string[] = [];
  const ended = watch(order);
  const pass = ended("pass", service.ready);
  await held.reached;
  const teardown = ended("teardown", f.close());
  expect(existsSync(f.root), "ROOT_KEPT_WHILE_THE_PASS_RUNS").toBe(true);
  held.release();
  await Promise.all([pass, teardown]);
  expect(order, "TEARDOWN_AFTER_THE_BOOT_PASS").toEqual(["pass", "teardown"]);
  expect(existsSync(f.root)).toBe(false);
});

test("teardown waits for an explicitly started pass", async () => {
  const f = (fixture = scheduleFixture());
  const held = hold("readActive");
  const service = f.service();
  await service.ready; // Nothing is stored yet, so the boot pass reads no file.
  const { id: proposalId } = await propose(f, "ithaca-explicit");
  // Publishing writes the file and its answer reads it, which is where this call waits.
  const order: string[] = [];
  const ended = watch(order);
  const publication = ended("publication", f.service().publish(f.owner, { proposalId }));
  await held.reached;
  const pass = ended("pass", service.reconcile());
  const teardown = ended("teardown", f.close());
  held.release();
  await Promise.all([publication, pass, teardown]);
  expect(order.at(-1), "TEARDOWN_AFTER_EVERY_PASS").toBe("teardown");
  expect(order.slice(0, -1).sort()).toEqual(["pass", "publication"]);
});

test("a pass that runs before teardown still pauses the task whose definition is gone", async () => {
  const f = (fixture = scheduleFixture());
  const id = await lostDefinition(f);
  expect(stateOf(f, id)).toEqual({ state: "active", blocked_reason: null });
  await f.service().ready;
  expect(stateOf(f, id), "DRIFT_STILL_PAUSES").toEqual({
    state: "paused",
    blocked_reason: "definition_drift",
  });
});

test("the runtime fixture waits for its own service's pass", async () => {
  const f = (fixture = scheduleFixture());
  await lostDefinition(f);
  const held = hold("readActive");
  const h = scheduleRuntime(f.db, { root: f.root, clock: f.clock, script: succeed("Unused.") });
  const order: string[] = [];
  const ended = watch(order);
  const pass = ended("pass", h.service.ready);
  await held.reached;
  const teardown = ended(
    "teardown",
    h.close().then(() => f.close()),
  );
  held.release();
  await Promise.all([pass, teardown]);
  expect(order, "RUNTIME_TEARDOWN_AFTER_THE_PASS").toEqual(["pass", "teardown"]);
  await expect(h.service.reconcile(), "RUNTIME_CLOSES_ITS_SERVICE").rejects.toThrow(
    "Schedule storage is closed.",
  );
});

test("teardown waits for a publication, which keeps its result", async () => {
  const f = (fixture = scheduleFixture());
  const { id: proposalId } = await propose(f, "ithaca-publish");
  const held = hold("publish");
  const order: string[] = [];
  const ended = watch(order);
  const publication = f.service().publish(f.owner, { proposalId });
  const published = ended("publication", publication);
  await held.reached;
  const teardown = ended("teardown", f.close());
  held.release();
  await Promise.all([published, teardown]);
  expect(order, "TEARDOWN_AFTER_THE_PUBLICATION").toEqual(["publication", "teardown"]);
  expect((await publication).task.state).toBe("active");
});

test("a failed boot pass still rejects for its caller and does not stop teardown", async () => {
  const f = (fixture = scheduleFixture());
  const failed = f.service({ brainRoot: join(f.root, "not-ithaca") });
  await expect(failed.ready).rejects.toThrow("Schedule storage is unavailable.");
  await failed.close();
});

test("a closed service starts nothing and queries nothing", async () => {
  const f = (fixture = scheduleFixture());
  const id = await lostDefinition(f);
  // Closed before its boot pass began: the pass is skipped, not failed.
  const unstarted = f.service();
  const closed = unstarted.close();
  await unstarted.ready;
  await closed;
  expect(stateOf(f, id), "CLOSED_BEFORE_BOOT_STARTS_NO_PASS").toEqual({
    state: "active",
    blocked_reason: null,
  });
  for (const late of [
    () => unstarted.list(f.owner, {}),
    () => unstarted.cancel(f.owner, id, { key: "late" }),
    () => unstarted.reconcile(),
  ])
    await expect(late(), "CLOSED_REFUSES_NEW_WORK").rejects.toThrow("Schedule storage is closed.");
  expect(stateOf(f, id)).toEqual({ state: "active", blocked_reason: null });
});

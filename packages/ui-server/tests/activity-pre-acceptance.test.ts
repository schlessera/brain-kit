/**
 * No Activity receipt of a turn can be recorded before the turn's run is placed (#5948): the run's acceptance is its
 * first write, so the Activity stream never treats a turn's receipt as host material for want of an account. The rule
 * and why it holds sit beside `isHostMaterial` (`packages/ui-server/src/activity/audience.ts`).
 *
 * Penelope (a proxy user, her own account) starts a chat through a real `WsHost` connection, and its backend emits a
 * tool call before it names the session, then the session, then a result: the receipts a turn can record earliest.
 * Every write the host makes to the Activity store is watched, and after each one every run the change log names
 * must already be placed with a principal.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { until } from "../../../tests/helpers/until";
import type { ActivityStore } from "../src/activity/store";
import { ACTIVITY_WRITE_METHODS } from "../src/activity/ordered-writes";
import { ownershipFixture } from "./helpers/session-ownership-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("a turn's acceptance is recorded before any receipt of it, and every run the change log names is placed from its first write", async () => {
  const f = await ownershipFixture(cleanups, { authMode: "proxy", activity: true });
  const store = f.host.activity!.store as ActivityStore;
  /** Each write in order, with the runs the change log names that no record places once it committed. */
  const writes: { method: string; principal?: string; unplaced: string[] }[] = [];
  const changedRuns = () =>
    (
      f.db.query("SELECT DISTINCT run_id AS runId FROM activity_changes").all() as {
        runId: string;
      }[]
    ).map((row) => row.runId);
  for (const method of ACTIVITY_WRITE_METHODS) {
    const original = store[method] as ((...args: unknown[]) => unknown) | undefined;
    if (typeof original !== "function") continue;
    const spy = spyOn(store, method).mockImplementation(((...args: unknown[]) => {
      const result = original.apply(store, args);
      writes.push({
        method,
        ...(method === "writeLifecycle" ? { principal: args[1] as string } : {}),
        unplaced: changedRuns().filter((runId) => store.runPrincipal!(runId).principalId === null),
      });
      return result;
    }) as never);
    cleanups.push(() => spy.mockRestore());
  }

  const penelope = await f.device(f.penelope);
  const hold = f.holdAnnouncement();
  penelope.send({ type: "chat_message", text: "Weave the shroud", requestId: "shroud" });
  await until(() => f.starts.length === 1, "the turn");
  // Before the backend names the session: the earliest receipt a turn can record.
  const bridge = f.starts[0]!.bridge;
  bridge.emit({ type: "tool_use_start", toolUseId: "loom", toolName: "Read" });
  hold();
  await until(() => f.bridges.length === 1, "the session");
  bridge.emit({ type: "tool_result", toolUseId: "loom", output: "the shroud", isError: false });
  f.finishers[0]!();
  await until(() => f.host.coordinator.bySession.size === 0, "the turn to end");
  await f.host.catalog.settled?.();

  const first = writes.findIndex((write) => write.method !== "writeLifecycle");
  expect(first, "A_RECEIPT_WAS_RECORDED").toBeGreaterThan(0);
  expect(writes[0], "ACCEPTANCE_IS_THE_FIRST_WRITE").toMatchObject({
    method: "writeLifecycle",
    principal: f.penelope.id,
  });
  expect(
    writes.filter((write) => write.unplaced.length > 0),
    "NO_RECEIPT_OF_AN_UNPLACED_RUN",
  ).toEqual([]);
  expect(
    writes.some((write) => write.method === "startSpan"),
    "THE_TURN_RECORDED_SPANS",
  ).toBe(true);
});

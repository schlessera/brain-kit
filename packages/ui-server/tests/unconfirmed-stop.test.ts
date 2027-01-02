/** A worker stop that is not confirmed ends its own turn, by name, and never another's (#4400). */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { STOP_EXIT_GRACE_MS } from "../src/brain/turn-scope";
import { scopeFixture } from "./helpers/scope-fixture";

type Worker = Parameters<NonNullable<StartTurnRequest["workerStarted"]>>[0];
function worker(freeze: () => boolean | void) {
  const exit = Promise.withResolvers<number>();
  const state = { freezes: 0, resumes: 0, kills: 0 };
  const control: Worker = {
    exited: exit.promise,
    freeze() {
      state.freezes++;
      return freeze();
    },
    resume() {
      state.resumes++;
      return true;
    },
    kill() {
      state.kills++;
      exit.resolve(137);
    },
  };
  return { state, control, exit: () => exit.resolve(0) };
}

/** The fixture's turn, and a second one that must never pay for the first. */
async function twoTurns(overrides = {}) {
  const f = scopeFixture(overrides);
  await f.begin();
  f.db
    .query("INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('scheria','Loom',0,0)")
    .run();
  const loom = { stopped: "" };
  await f.journal.begin(
    "loom",
    {
      sessionId: "scheria",
      actor: "interactive",
      model: null,
      profile: "governed",
      policyHash: null,
    },
    (error) => (loom.stopped = error.message),
  );
  await f.scope.begin("loom", {
    sessionId: "scheria",
    principalId: "penelope",
    origin: "interactive",
    profile: "governed",
    policy: f.policy,
    source: "policy",
    hardTimeoutMs: 60_000,
    current: () => !loom.stopped,
    stop: (reason) => (loom.stopped = reason),
  });
  const peer = worker(() => true);
  f.scope.workerStarted("loom", peer.control);
  const observeResult = async () => {
    writeFileSync(join(f.brain, "ithaca.md"), "Odysseus reaches Ithaca.");
    await f.journal.toolEnded("voyage", "shell-landfall");
  };
  return { f, loom, peer, observeResult };
}

test("a stop that fails once and then succeeds costs the turn nothing", async () => {
  const { f, loom, peer, observeResult } = await twoTurns();
  let failures = 1;
  const own = worker(() => {
    if (failures-- > 0) throw new Error("the tree moved");
    return true;
  });
  try {
    f.scope.workerStarted("voyage", own.control);
    await observeResult();
    expect(own.state, "ONE_FAILED_STOP_IS_RETRIED").toEqual({ freezes: 2, resumes: 1, kills: 0 });
    expect([f.stopped, loom.stopped]).toEqual(["", ""]);
    expect(f.journal.summary("voyage").changedFiles, "RESULT_IS_OBSERVED").toBe(1);
  } finally {
    own.exit();
    peer.exit();
    await f.close();
  }
});

test("a stop that keeps failing ends its own turn by name, after the result was observed", async () => {
  const { f, loom, peer, observeResult } = await twoTurns();
  const own = worker(() => {
    throw new Error("Worker process tree did not confirm its frozen state");
  });
  try {
    f.scope.workerStarted("voyage", own.control);
    await observeResult();
    expect(own.state).toEqual({ freezes: 2, resumes: 0, kills: 1 });
    expect(f.stopped, "OUTCOME_NAMES_THE_FREEZE_FAILURE").toContain(
      "Worker process tree did not confirm its frozen state",
    );
    expect(f.journal.summary("voyage").changedFiles, "RESULT_IS_OBSERVED").toBe(1);
    expect(loom.stopped, "ONLY_THAT_TURN_ENDS").toBe("");
    expect(peer.state).toEqual({ freezes: 1, resumes: 1, kills: 0 });
  } finally {
    peer.exit();
    await f.close();
  }
});

test("a stop that failed only after its own deadline is not repeated", async () => {
  const { f, peer, observeResult } = await twoTurns();
  const own = worker(() => {
    Bun.sleepSync(1_050);
    throw new Error("deadline passed");
  });
  try {
    f.scope.workerStarted("voyage", own.control);
    await observeResult();
    expect(own.state.freezes, "A_SPENT_DEADLINE_IS_NOT_DOUBLED").toBe(1);
    expect(f.stopped).toContain("deadline passed");
  } finally {
    peer.exit();
    await f.close();
  }
});

for (const exits of [true, false])
  test(`a worker that reports no stop ${exits ? "and exits costs nothing" : "but keeps running ends its turn"}`, async () => {
    const { f, loom, peer, observeResult } = await twoTurns();
    const own = worker(() => false);
    try {
      f.scope.workerStarted("voyage", own.control);
      const observed = observeResult();
      if (exits) own.exit();
      await observed;
      await Bun.sleep(STOP_EXIT_GRACE_MS + 50);
      expect(Boolean(f.stopped), "ONLY_A_LIVE_UNSTOPPED_WORKER_ENDS_THE_TURN").toBe(!exits);
      expect(own.state.kills).toBe(exits ? 0 : 1);
      expect(loom.stopped).toBe("");
    } finally {
      own.exit();
      peer.exit();
      await f.close();
    }
  });

for (const receipt of [undefined, false] as const)
  test(`a worker admitted during a pause whose stop returns ${receipt} ends that turn with a stored cause`, async () => {
    const { f, loom, peer } = await twoTurns({ max_tool_calls: 1 });
    const own = worker(() => true),
      late = worker(() => receipt);
    try {
      f.scope.workerStarted("voyage", own.control);
      f.scope.toolCall("voyage", "loom-call");
      await f.journal.idle();
      expect(f.receipt()).toMatchObject({ state: "paused", frozen: true });
      f.scope.workerStarted("voyage", late.control);
      if (receipt === false) await Bun.sleep(STOP_EXIT_GRACE_MS + 50);
      expect(late.state.kills, "UNCONFIRMED_LATE_WORKER_IS_STOPPED").toBe(1);
      expect(own.state.kills).toBe(1);
      expect(f.stopped).toContain("could not confirm that this turn's worker stopped");
      await f.journal.idle();
      const stored = f.db.query("SELECT summary FROM turn_scope WHERE turn_id='voyage'").get() as {
        summary: string;
      } | null;
      expect(stored?.summary, "THE_CAUSE_IS_STORED").toContain(
        "could not confirm that this turn's worker stopped",
      );
      expect(f.receipt()).toMatchObject({ state: "stopped", frozen: false });
      expect(loom.stopped, "ONLY_THAT_TURN_ENDS").toBe("");
    } finally {
      peer.exit();
      await f.close();
    }
  });

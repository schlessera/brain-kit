/** #4292: a result's hold is taken with the turn's next model request, under eight conditions. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFERRED_HOLD_MS } from "../src/brain/deferred-hold.js";
import { deferredHoldFixture } from "./helpers/deferred-hold-fixture.js";

type Fixture = Awaited<ReturnType<typeof deferredHoldFixture>>;
const using = async (
  options: Parameters<typeof deferredHoldFixture>[0],
  run: (f: Fixture) => Promise<void>,
) => {
  const f = await deferredHoldFixture(options);
  try {
    await run(f);
  } finally {
    await f.close();
  }
};
const write = (f: Fixture, name: string) =>
  writeFileSync(join(f.brain, `${name}.md`), "Odysseus reaches Ithaca.");
/** A second active turn, whose worker may still write. */
const secondTurn = (f: Fixture) =>
  f.journal.begin(
    "loom",
    { sessionId: null, actor: "interactive", model: null, profile: "governed", policyHash: null },
    () => {},
  );

test("the next request leaves with the worker stopped, and its response waits for the observation", () =>
  using({}, async (f) => {
    await f.converse();
    const open = f.holdCheckpoints();
    write(f, "voyage");
    const observed = f.tool("shell");
    expect(f.workerStopped(), "THE_RESULT_LEAVES_THE_WORKER_RUNNING").toBe(false);
    f.send("continuation");
    await f.until(() => f.sent.length === 2);
    expect(f.sent[1], "THE_REQUEST_LEAVES_ONLY_AFTER_A_CONFIRMED_STOP").toMatchObject({
      body: "continuation",
      workerStopped: true,
    });
    // The whole answer is in the relay's hands well within this; the worker reads none of it.
    await Bun.sleep(150);
    expect(f.received("continuation", "first"), "NO_RESPONSE_BEFORE_THE_COMMIT").toBeUndefined();
    const opened = Date.now();
    open();
    await observed;
    await f.until(() => f.received("continuation") !== undefined);
    const hold = f.holds.at(-1)!;
    expect(hold).toMatchObject({
      cause: "tool",
      toolUseId: "shell",
      changedPaths: 1,
      inferenceInFlight: true,
    });
    expect(
      f.received("continuation", "first")!.at,
      "THE_RESPONSE_FOLLOWS_THE_OBSERVATION",
    ).toBeGreaterThanOrEqual(opened);
  }));

test("a result no request follows is observed after the fallback", () =>
  using({}, async (f) => {
    await f.converse();
    write(f, "voyage");
    const ended = performance.now(),
      before = f.holds.length;
    const observed = f.tool("shell");
    expect(f.holds.length).toBe(before);
    await observed;
    expect(f.holds.length, "THE_FALLBACK_TAKES_THE_HOLD").toBe(before + 1);
    expect(performance.now() - ended).toBeGreaterThanOrEqual(DEFERRED_HOLD_MS - 1);
    expect(f.holds.at(-1)).toMatchObject({ cause: "tool", toolUseId: "shell", changedPaths: 1 });
  }));

/** What makes the next request ambiguous, or another writer possible. */
const immediate: [string, (f: Fixture) => Promise<unknown> | void][] = [
  [
    "a sibling call or a subagent's parent call is pending",
    (f) => f.journal.toolStarted("voyage", "parent", "Task", true),
  ],
  [
    "another turn's call is pending",
    async (f) => {
      await secondTurn(f);
      f.journal.toolStarted("loom", "weave", "Bash", true);
    },
  ],
  [
    "another turn may still be writing",
    async (f) => {
      await secondTurn(f);
      f.journal.toolStarted("loom", "weave", "Bash", true);
      await f.journal.toolEnded("loom", "weave");
    },
  ],
  [
    "an observation is already running",
    (f) => {
      void f.journal.observe();
    },
  ],
];
for (const [name, arrange] of immediate)
  test(`the hold is taken at the result while ${name}`, () =>
    using({}, async (f) => {
      await f.converse();
      await arrange(f);
      const observed = f.tool("shell");
      expect(f.workerStopped(), "THE_RESULT_STOPS_THE_WORKER").toBe(true);
      expect(f.holds.at(-1)!.toolUseId).toBe("shell");
      await observed;
    }));

test("the hold is taken at the result before the relay's first request, for an unknown call and beside an open stream", () => {
  let finish!: () => void;
  return using(
    {
      respond: (body) =>
        body === "title"
          ? new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("Odyssey"));
                  finish = () => controller.close();
                },
              }),
            )
          : new Response("Penelope"),
    },
    async (f) => {
      const first = f.tool("before-any-request");
      expect(f.workerStopped(), "NO_RELAY_NO_DEFERRAL").toBe(true);
      await first;
      await f.converse();
      const unknown = f.journal.toolEnded("voyage", "never-started");
      expect(f.workerStopped(), "UNKNOWN_CALL_IS_AMBIGUOUS").toBe(true);
      await unknown;
      f.send("title");
      await f.until(() => f.received("title", "first") !== undefined);
      const beside = f.tool("beside-a-stream");
      expect(f.workerStopped(), "A_STREAM_COULD_ANSWER_FIRST").toBe(true);
      await beside;
      finish();
    },
  );
});

/** Each takes the armed hold itself, as its own observation: none is merged. */
const claims: [string, (f: Fixture) => unknown, boolean?][] = [
  ["a new tool", (f) => f.journal.toolStarted("voyage", "next", "Bash", true)],
  [
    "a new worker",
    (f) =>
      f.scope.workerStarted("voyage", {
        exited: f.exited,
        freeze: () => true,
        resume: () => true,
        kill() {},
      } as unknown as Parameters<Fixture["scope"]["workerStarted"]>[1]),
  ],
  ["another observation", (f) => f.journal.observe(), true],
  ["another turn's admission", (f) => secondTurn(f), true],
  ["the turn's end", (f) => f.journal.finish("voyage"), true],
  ["the journal's shutdown", (f) => void f.journal.close().catch(() => {})],
];
for (const [name, act, holds] of claims)
  test(`${name} takes an armed hold first, once`, () =>
    using({}, async (f) => {
      await f.converse();
      write(f, "voyage");
      const before = f.holds.length,
        observed = f.tool("shell");
      expect(f.holds.length).toBe(before);
      const acted = act(f);
      expect(f.workerStopped(), "THE_CLAIM_IS_SYNCHRONOUS").toBe(true);
      expect(
        f.holds.slice(before).map((hold) => hold.toolUseId),
        "ITS_OWN_HOLD_COMES_FIRST",
      ).toEqual(["shell", ...(holds ? [undefined] : [])]);
      await observed;
      await acted;
      expect(f.holds[before]!.changedPaths, "THE_RESULT_KEEPS_ITS_CHANGES").toBe(1);
      await Bun.sleep(DEFERRED_HOLD_MS + 20);
      expect(
        f.holds.filter((hold) => hold.toolUseId === "shell"),
        "THE_FALLBACK_FINDS_NOTHING",
      ).toHaveLength(1);
    }));

test("only one request may precede the verdict; a second one waits for it", () =>
  using({}, async (f) => {
    await f.converse();
    const open = f.holdCheckpoints();
    const observed = f.tool("shell");
    const first = f.ask("first");
    await f.until(() => f.sent.length === 2);
    const second = f.ask("second");
    await Bun.sleep(100);
    expect(
      f.sent.map((request) => request.body),
      "THE_SECOND_WAITS",
    ).toEqual(["opening", "first"]);
    open();
    await observed;
    expect(await (await second).text()).toBe("Penelope answers second");
    expect(await (await first).text()).toBe("Penelope answers first");
  }));

test("a stop nobody confirmed sends nothing before the verdict", () => {
  let confirmed = true;
  return using(
    {
      freeze(stop) {
        stop();
        if (confirmed) return true;
      },
    },
    async (f) => {
      await f.converse();
      confirmed = false;
      const open = f.holdCheckpoints();
      const observed = f.tool("shell");
      const answer = f.ask("continuation");
      await f.until(() => f.checkpoints > 0 && f.workerStopped());
      await Bun.sleep(100);
      expect(f.sent, "UNCONFIRMED_STOP_SENDS_NOTHING").toHaveLength(1);
      open();
      await observed;
      expect(await (await answer).text()).toBe("Penelope answers continuation");
    },
  );
});

test("a stop that fails ends the turn and its request is never sent", () => {
  let fails = false;
  return using(
    {
      freeze(stop) {
        if (fails) throw new Error("the worker cannot be stopped");
        return stop();
      },
    },
    async (f) => {
      await f.converse();
      fails = true;
      const observed = f.tool("shell");
      const answer = f.ask("continuation").catch(() => undefined);
      await f.exited;
      expect(f.turnStopped, "THE_TURN_ENDS").toContain("could not confirm");
      await observed;
      await answer;
      expect(f.sent, "FAILED_STOP_SENDS_NOTHING").toHaveLength(1);
    },
  );
});

test("a cap found by the observation is recorded and pauses the turn before the response is read", () =>
  using({ scope: { max_files_changed: 1 } }, async (f) => {
    await f.converse();
    write(f, "voyage");
    const open = f.holdCheckpoints(),
      observed = f.tool("shell");
    f.send("continuation");
    await f.until(() => f.sent.length === 2);
    const waiting = f.ask("waiting");
    await Bun.sleep(50);
    open();
    await observed;
    expect(f.receipt()).toMatchObject({ dimension: "files_changed", state: "paused" });
    const resolved = f.credentials.length,
      later = f.ask("later");
    // The owner's client reads the receipt back from the committed row.
    expect(await f.scope.decide(f.message("readback"), true)).toMatchObject({ state: "pending" });
    await Bun.sleep(150);
    expect(f.workerStopped()).toBe(true);
    expect(f.received("continuation", "first"), "PAUSED_BEFORE_ANY_RESPONSE").toBeUndefined();
    expect(f.sent, "A_PAUSED_TURN_SENDS_NOTHING_MORE").toHaveLength(2);
    expect(f.credentials, "NO_CREDENTIAL_AGES_BEHIND_A_PAUSE").toHaveLength(resolved);
    expect(await f.scope.decide(f.message("continue"), true)).toMatchObject({ state: "accepted" });
    await f.until(() => f.received("continuation") !== undefined);
    expect(await (await waiting).text()).toBe("Penelope answers waiting");
    expect(await (await later).text()).toBe("Penelope answers later");
  }));

test("a cap pause whose save matches no row stops the turn as unrecorded", () =>
  using({ scope: { max_files_changed: 1 } }, async (f) => {
    await f.converse();
    write(f, "voyage");
    const open = f.holdCheckpoints(),
      observed = f.tool("shell");
    f.send("continuation");
    await f.until(() => f.sent.length === 2);
    f.db.exec("DELETE FROM turn_scope WHERE turn_id='voyage'");
    open();
    await observed.catch(() => {});
    // A pause that went unnoticed keeps its worker, so the wait has its own end.
    await Promise.race([f.exited, Bun.sleep(5_000)]);
    expect(f.turnStopped, "UNSTORED_PAUSE_IS_UNRECORDED").toContain("could not be recorded");
    expect(f.received("continuation", "first"), "NO_RESPONSE_AFTER_AN_UNRECORDED_PAUSE").toBe(
      undefined,
    );
  }));

test("an upstream lost during a capped observation is recorded as that, and the pause stands", () =>
  using(
    {
      scope: { max_files_changed: 1 },
      respond: (body) =>
        body === "opening"
          ? new Response("Penelope answers opening")
          : new Promise<Response>(() => {}),
    },
    async (f) => {
      await f.converse();
      write(f, "voyage");
      const open = f.holdCheckpoints(),
        observed = f.tool("shell");
      f.send("continuation");
      await f.until(() => f.sent.length === 2);
      await f.loseUpstream();
      open();
      await observed;
      expect(f.receipt()).toMatchObject({ dimension: "files_changed", state: "paused" });
      expect(f.records.at(-1), "THE_REQUEST_LEFT_AND_FAILED_UPSTREAM").toMatchObject({
        outcome: "failed",
        reason: "upstream_unreachable",
      });
      expect(f.turnStopped).toBe("");
      expect(f.workerStopped(), "THE_FAILURE_IS_NOT_READ_WHILE_PAUSED").toBe(true);
      expect(f.received("continuation", "first")).toBeUndefined();
    },
  ));

test("a failed observation stops the turn and its response is never read", () =>
  using({}, async (f) => {
    await f.converse();
    const open = f.holdCheckpoints();
    write(f, "voyage");
    const observed = f.tool("shell").catch((error: unknown) => error);
    f.send("continuation");
    await f.until(() => f.sent.length === 2);
    const second = f.ask("second");
    f.native.failNextCheckpoint(new Error("the checkpoint failed"));
    open();
    expect(await observed).toBeInstanceOf(Error);
    await f.exited;
    expect(f.received("continuation", "first"), "NO_RESPONSE_AFTER_A_FAILURE").toBeUndefined();
    expect((await second).status, "A_WAITING_REQUEST_IS_REFUSED").toBeGreaterThanOrEqual(400);
    expect(f.sent).toHaveLength(2);
    expect(
      f.records.map((record) => record.reason),
      "THE_WAITING_REQUEST_RECORDS_THE_TURNS_STOP",
    ).toContain("turn_cancelled");
  }));

test("a request that ends while it waits is not sent", () =>
  using({}, async (f) => {
    await f.converse();
    const open = f.holdCheckpoints();
    const observed = f.tool("shell");
    const first = f.ask("first");
    await f.until(() => f.sent.length === 2);
    const abort = new AbortController(),
      second = f.ask("second", "POST", abort.signal).catch((error: unknown) => error);
    await Bun.sleep(50);
    abort.abort();
    await second;
    open();
    await observed;
    await (await first).text();
    await Bun.sleep(50);
    expect(
      f.sent.map((request) => request.body),
      "ABORTED_NEVER_LEAVES",
    ).toEqual(["opening", "first"]);
  }));

const answers: [string, (f: Fixture) => Promise<Response>, number, object[]][] = [
  // No request to record: the relay has no such route.
  ["a refused route", (f) => f.ask("", "GET"), 405, []],
  [
    "a refused admission",
    (f) => {
      f.refuseAdmission();
      return f.ask("continuation");
    },
    403,
    [{ outcome: "denied", reason: "call_not_admitted" }],
  ],
  [
    "a lost credential",
    (f) => {
      f.loseCredentials();
      return f.ask("continuation");
    },
    502,
    [{ outcome: "failed", reason: "inference_credentials_unavailable" }],
  ],
];
for (const [name, ask, status, recorded] of answers)
  test(`${name} is answered only once the armed hold is taken`, () =>
    using({}, async (f) => {
      await f.converse();
      const open = f.holdCheckpoints(),
        before = f.holds.length,
        requests = f.records.length;
      const observed = f.tool("shell");
      expect((await ask(f)).status).toBe(status);
      expect(f.workerStopped(), "THE_ANSWER_FINDS_A_STOPPED_WORKER").toBe(true);
      expect(f.holds).toHaveLength(before + 1);
      expect(f.sent).toHaveLength(1);
      open();
      await observed;
      const answered = f.records.slice(requests);
      expect(answered, "THE_HOLD_KEEPS_THE_REQUESTS_OWN_REASON").toHaveLength(recorded.length);
      expect(answered).toMatchObject(recorded);
    }));

test("a large answer waits out a ten second observation and arrives whole", () => {
  const size = 8 * 1024 * 1024;
  return using(
    { respond: (body) => new Response(body === "continuation" ? "x".repeat(size) : "Penelope") },
    async (f) => {
      await f.converse();
      const open = f.holdCheckpoints();
      const observed = f.tool("shell");
      f.send("continuation");
      await f.until(() => f.sent.length === 2);
      await Bun.sleep(10_000);
      expect(f.received("continuation", "first"), "NOTHING_READ_IN_TEN_SECONDS").toBeUndefined();
      open();
      await observed;
      await f.until(() => f.received("continuation") !== undefined);
      expect(f.received("continuation")!.bytes, "THE_ANSWER_IS_WHOLE").toBe(size);
    },
  );
});

/**
 * A pending question when the host's hard turn limit runs out (#3356),
 * through the real host, coordinator, bridge and dispatch, for all four ask
 * kinds.
 *
 * The limit stays a hard elapsed-time limit that counts the wait for the
 * user: a question neither pauses nor restarts it. When it runs out, the
 * question is drained, a late answer is closed rather than accepted, and the
 * turn's cancelled terminal frames say the host's limit ended it, so the
 * conversation can show a timeout rather than an unexplained stop. A cancel
 * someone asked for never says so, and an answer that won the race stays the
 * accepted one.
 *
 * The limit is the host's real registered timer, held on a test clock
 * (docs/process/test-waits.md, "Production timer"). It is armed several
 * awaits before the backend's startTurn, so on a loaded runner a real 300 ms
 * limit could run out before a question asked 200 ms into startTurn, and the
 * case then tested a question raised after its turn's drain (#3553). Both
 * orders are now cases of their own.
 *
 * The clock holds timers by their delay, so the limit is one no other timer in
 * the process uses, and each case checks that the one timer held is the host's
 * own (#6797). A 250 ms limit also held an activity write's flush timer and
 * the network counts an earlier test file left running.
 */
import { interactiveCapabilities } from "./helpers/fake-backend.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOST_TIMEOUT_OUTCOME_DETAIL,
  type AskUserFormSpec,
  type AskUserListSpec,
  type AskUserQuestion,
  type AskUserRankSpec,
  type ClientMessage,
  type ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { createOffloopActivityStore } from "../src/activity/store-writes";
import { createActivityStream } from "../src/activity/stream";
import { createUiDb } from "../src/db/client";
import { openSqliteWriter } from "../src/db/write-worker";
import { createWsHandlers } from "../src/ws/connection";
import { handleClientMessage as dispatch } from "../src/ws/dispatch";
import { fakeClient } from "./helpers/fake-socket";
import {
  closeDb,
  resetForTests,
  setActivityForTests,
  setBackendForTests,
  testHost,
} from "./helpers/test-host";
import { testAuthorization, testPrincipal } from "./helpers/principal";
import { until as waitFor } from "../../../tests/helpers/until";

type Kind = "ask_user" | "ask_user_list" | "ask_user_rank" | "ask_user_form";
const KINDS: Kind[] = ["ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"];

/** The turn limit, a delay no other timer in the process uses. It passes on the test clock only. */
const LIMIT = 7_654_321;

const QUESTIONS: AskUserQuestion[] = [
  {
    question: "Which harbour first?",
    header: "Harbour",
    multiSelect: false,
    options: [
      { label: "Ithaca", description: "Home" },
      { label: "Pylos", description: "Nestor’s court" },
    ],
  },
];
const LIST: AskUserListSpec = {
  prompt: "Which stores are aboard?",
  scale: [{ label: "Aboard" }, { label: "Missing" }],
  items: [
    { id: "oars", label: "Spare oars" },
    { id: "wine", label: "Wine from Maron" },
  ],
  allowSkip: true,
  notes: true,
};
const RANK: AskUserRankSpec = {
  prompt: "Rank the landings",
  items: [
    { id: "aeolia", label: "Aeolia" },
    { id: "scheria", label: "Scheria" },
  ],
};
const FORM: AskUserFormSpec = {
  prompt: "Plan the crossing",
  nodes: [
    {
      id: "course",
      kind: "single",
      prompt: "Which course?",
      options: [{ label: "Coast" }, { label: "Open sea" }],
    },
  ],
};

function answerFrame(kind: Kind, extra: Record<string, unknown>): ClientMessage {
  const base = { requestId: "req-1", ...extra };
  switch (kind) {
    case "ask_user":
      return {
        type: "ask_user_response",
        ...base,
        answers: { "Which harbour first?": "Ithaca" },
      } as ClientMessage;
    case "ask_user_list":
      return {
        type: "ask_user_list_response",
        ...base,
        answers: { oars: "Aboard" },
      } as ClientMessage;
    case "ask_user_rank":
      return {
        type: "ask_user_rank_response",
        ...base,
        order: ["scheria", "aeolia"],
        unchanged: false,
      } as ClientMessage;
    case "ask_user_form":
      return {
        type: "ask_user_form_response",
        ...base,
        answers: { course: { value: "Coast" } },
      } as ClientMessage;
  }
}

function ask(bridge: BackendBridge, kind: Kind): Promise<unknown> {
  switch (kind) {
    case "ask_user":
      return bridge.askUser!("req-1", QUESTIONS);
    case "ask_user_list":
      return bridge.askUserList!("req-1", LIST);
    case "ask_user_rank":
      return bridge.askUserRank!("req-1", RANK);
    case "ask_user_form":
      return bridge.askUserForm!("req-1", FORM);
  }
}

/**
 * The host's turn-limit timer, held on a logical clock. Every `setTimeout`
 * registered with the limit's delay is held; every other timer runs natively.
 * `advanceTo` runs held callbacks that are due, in registration order.
 */
function turnLimitClock(limitMs: number) {
  const descriptors = (["setTimeout", "clearTimeout"] as const).map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name)!,
  );
  const nativeSet = globalThis.setTimeout;
  const nativeClear = globalThis.clearTimeout;
  type Held = { delay: number; due: number; fn: () => void; cleared: boolean; fired: boolean };
  const registrations: Held[] = [];
  let now = 0;
  const held = new Set<Held>();
  Object.defineProperty(globalThis, "setTimeout", {
    ...descriptors[0],
    value: ((fn: (...a: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay !== limitMs) return nativeSet(fn, delay, ...args);
      const timer: Held = {
        delay,
        due: now + delay,
        fn: () => fn(...args),
        cleared: false,
        fired: false,
      };
      registrations.push(timer);
      held.add(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...descriptors[1],
    value: ((handle: unknown) => {
      if (held.has(handle as Held)) {
        (handle as Held).cleared = true;
        held.delete(handle as Held);
        return;
      }
      nativeClear(handle as ReturnType<typeof setTimeout>);
    }) as typeof clearTimeout,
  });
  return {
    registrations,
    advanceTo(ms: number) {
      now = ms;
      for (const timer of registrations) {
        if (!held.has(timer) || timer.due > now) continue;
        held.delete(timer);
        timer.fired = true;
        timer.fn();
      }
    },
    restore() {
      Object.defineProperty(globalThis, "setTimeout", descriptors[0]);
      Object.defineProperty(globalThis, "clearTimeout", descriptors[1]);
    },
    descriptors,
  };
}

/** A gate the test opens: the backend asks once it opens. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * A backend that names its session (after its `nameWhen` gate), waits `askAfterMs` (or its
 * `askWhen` gate), asks, and ends its turn the way the Claude turn runner does: an aborted
 * turn emits `status: cancelled` and a cancelled `result`; an answered one waits
 * `answerHoldMs` and succeeds.
 */
type Timing = {
  nameWhen?: Promise<void>;
  askAfterMs?: number;
  askWhen?: Promise<void>;
  answerHoldMs?: number;
};

function askingBackend(kind: Kind, timing: Timing) {
  const settlements: unknown[] = [];
  const failures: Error[] = [];
  const clock: { startedAt?: number; askedAt?: number; abortedAt?: number } = {};
  const backend: AgentBackend = {
    id: "fake",
    bridgeToolPrefix: "",
    capabilities: interactiveCapabilities(),
    listProfiles: () => [{ id: "default", label: "Default" }],
    async startTurn({ bridge, signal }) {
      clock.startedAt = performance.now();
      signal.addEventListener(
        "abort",
        () => {
          clock.abortedAt = performance.now();
        },
        { once: true },
      );
      if (timing.nameWhen) await timing.nameWhen;
      bridge.emit({ type: "session_info", sessionId: "s1", isNew: true, providerId: "default" });
      await (timing.askWhen ?? Bun.sleep(timing.askAfterMs ?? 0));
      clock.askedAt = performance.now();
      try {
        settlements.push(await ask(bridge, kind));
        if (timing.answerHoldMs)
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, timing.answerHoldMs);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve(undefined);
              },
              { once: true },
            );
          });
      } catch (error) {
        failures.push(error as Error);
      }
      if (signal.aborted) {
        bridge.emit({ type: "status", status: "cancelled" });
        bridge.emit({
          type: "result",
          sessionId: "s1",
          outcome: "cancelled",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      } else {
        bridge.emit({
          type: "result",
          sessionId: "s1",
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      }
    },
    async listSessions() {
      return [];
    },
    async getHistory() {
      return [];
    },
  };
  return { backend, settlements, failures, clock };
}

const asPrincipal = (id: string) => ({
  principal: testPrincipal(id),
  authorization: testAuthorization(id),
});

async function dispatched(kind: Kind, timing: Timing) {
  const fixture = askingBackend(kind, timing);
  setBackendForTests(fixture.backend);
  const host = testHost();
  // The configured value, as an operator sets it; nothing here changes it later.
  host.turnTimeoutMs = LIMIT;
  const c = fakeClient();
  await createWsHandlers(host, testPrincipal()).onOpen({} as Event, c.ws);
  await dispatch(
    host,
    c.ws,
    { type: "chat_message", text: "Ask me" },
    asPrincipal("test-principal"),
  );
  const send = async (msg: ClientMessage) => {
    const before = c.sent.length;
    await dispatch(host, c.ws, msg, asPrincipal("test-principal"));
    return c.sent.slice(before);
  };
  const terminal = () =>
    c.sent.find((f) => f.type === "result") as
      | Extract<ServerMessage, { type: "result" }>
      | undefined;
  return { ...fixture, host, c, send, terminal };
}

const requestTypeOf = (kind: Kind) =>
  kind === "ask_user" ? "ask_user_request" : `${kind}_request`;

async function started(kind: Kind, timing: Timing) {
  const fixture = await dispatched(kind, timing);
  await waitFor(() => fixture.c.sent.some((f) => f.type === requestTypeOf(kind)));
  const request = fixture.c.sent.find((f) => f.type === requestTypeOf(kind)) as {
    turnId: string;
    sessionId: string;
  };
  return { ...fixture, request };
}

/** The turn's own limit, once it runs: the timer the host armed for it, and the only one the clock holds. */
function hostLimit(
  clock: ReturnType<typeof turnLimitClock>,
  host: Awaited<ReturnType<typeof dispatched>>["host"],
) {
  const turns = [...host.coordinator.running];
  expect(turns, "ONE_TURN_RUNS").toHaveLength(1);
  const armed = turns[0]!.timeoutHandle as unknown;
  expect(
    clock.registrations.map((timer) => ({ delay: timer.delay, hosts: timer === armed })),
    "ONLY_THE_HOSTS_TURN_LIMIT_IS_HELD",
  ).toEqual([{ delay: LIMIT, hosts: true }]);
  return clock.registrations[0]!;
}

/**
 * The host records activity in a real store whose writes commit in the write
 * worker. The write that opens the turn's record commits; every later write to
 * it is held until `release`, then committed.
 */
function heldActivity() {
  const root = mkdtempSync(join(tmpdir(), "ask-turn-limit-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const real = createOffloopActivityStore(db, writer, { writer: "odysseus" });
  const gated = gate();
  const writes = { started: 0, settled: 0 };
  const store: typeof real = Object.create(real, {
    writeLifecycle: {
      value: async (...args: Parameters<typeof real.writeLifecycle>) => {
        if (writes.started++ > 0) await gated.opened;
        try {
          return await real.writeLifecycle(...args);
        } finally {
          writes.settled++;
        }
      },
    },
  });
  const stream = createActivityStream(store);
  setActivityForTests({ store, stream });
  return {
    writer,
    writes,
    release: gated.open,
    async close() {
      gated.open();
      await waitFor(() => writes.started === writes.settled);
      stream.close();
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const receipts = (frames: ServerMessage[]) => frames.filter((f) => f.type === "ask_answer_receipt");
const cancelledStatuses = (frames: ServerMessage[]) =>
  frames.filter(
    (f): f is Extract<ServerMessage, { type: "status" }> =>
      f.type === "status" && f.status === "cancelled",
  );

const pendingAsks = (host: Awaited<ReturnType<typeof dispatched>>["host"]) =>
  host.coordinator.pendingAskUser.size +
  host.coordinator.pendingAskUserList.size +
  host.coordinator.pendingAskUserRank.size +
  host.coordinator.pendingAskUserForm.size;

describe("a pending question when the host's turn limit runs out", () => {
  let clock: ReturnType<typeof turnLimitClock> | undefined;
  beforeEach(() => {
    resetForTests();
    closeDb();
  });
  afterEach(() => {
    clock?.restore();
    if (clock)
      expect(
        ["setTimeout", "clearTimeout"].map((name) =>
          Object.getOwnPropertyDescriptor(globalThis, name),
        ),
        "TURN_LIMIT_TIMER_DESCRIPTORS_RESTORED",
      ).toEqual(clock.descriptors);
    clock = undefined;
    resetForTests();
    closeDb();
  });

  for (const kind of KINDS) {
    describe(kind, () => {
      test("expires at the original elapsed deadline, counting the wait, and says the host's limit ended it", async () => {
        // The question arrives two thirds of the way in. A limit restarted
        // by the question would end the turn a whole limit after it.
        clock = turnLimitClock(LIMIT);
        const asks = gate();
        const f = await dispatched(kind, { askWhen: asks.opened });
        const { host, c, send, failures, settlements, terminal } = f;
        // The limit is armed once, at the configured value, before the backend runs.
        await waitFor(() => f.clock.startedAt !== undefined);
        expect(
          clock.registrations.map((timer) => timer.delay),
          "TURN_LIMIT_ARMED_ONCE_AT_CONFIGURED_VALUE",
        ).toEqual([LIMIT]);
        const limit = hostLimit(clock, host);
        clock.advanceTo(Math.floor((LIMIT * 2) / 3));
        asks.open();
        await waitFor(() => c.sent.some((frame) => frame.type === requestTypeOf(kind)));
        const request = c.sent.find((frame) => frame.type === requestTypeOf(kind)) as {
          turnId: string;
        };
        // The question neither pauses nor restarts the limit.
        expect(
          clock.registrations.map(({ delay, due, cleared, fired }) => ({
            delay,
            due,
            cleared,
            fired,
          })),
          "TURN_LIMIT_NOT_RESTARTED_BY_QUESTION",
        ).toEqual([{ delay: LIMIT, due: LIMIT, cleared: false, fired: false }]);
        clock.advanceTo(LIMIT - 1);
        expect(limit.fired, "TURN_LIMIT_NOT_EARLY").toBe(false);
        expect(pendingAsks(host)).toBe(1);
        expect(terminal()).toBeUndefined();
        // The original deadline, a third of the limit after the question, ends it.
        clock.advanceTo(LIMIT);
        expect(limit.fired, "TURN_LIMIT_FIRES_AT_ORIGINAL_DEADLINE").toBe(true);
        await waitFor(() => terminal() !== undefined);

        // The pending question was drained, not answered.
        await waitFor(() => failures.length === 1);
        expect(failures[0]!.message).toContain("Turn timed out");
        expect(settlements).toEqual([]);
        expect(pendingAsks(host)).toBe(0);

        // The terminal says so: still cancelled, never a success.
        expect(cancelledStatuses(c.sent)).toEqual([
          expect.objectContaining({ detail: "Turn timed out", turnId: request.turnId }),
        ]);
        expect(terminal()).toMatchObject({
          outcome: "cancelled",
          outcomeDetail: HOST_TIMEOUT_OUTCOME_DETAIL,
          isError: false,
          turnId: request.turnId,
        });
        await waitFor(() => host.coordinator.running.size === 0);

        // A late answer to the ended question is closed, never accepted.
        const late = await send(
          answerFrame(kind, { submissionId: "sub-late", turnId: request.turnId, sessionId: "s1" }),
        );
        expect(receipts(late)[0]).toMatchObject({ state: "closed", reason: "ended" });
        expect(host.coordinator.askOutcome("req-1")?.state).not.toBe("accepted");
        expect(settlements).toEqual([]);
      });

      test("a question raised after the limit ran out is refused at once, and the turn still ends with the host's limit", async () => {
        // The order a loaded runner produced (#3553): the limit is armed before
        // startTurn and runs out before the backend reaches its question.
        clock = turnLimitClock(LIMIT);
        const asks = gate();
        const f = await dispatched(kind, { askWhen: asks.opened });
        const { host, c, send, failures, settlements, terminal } = f;
        await waitFor(() => f.clock.startedAt !== undefined);
        hostLimit(clock, host);
        clock.advanceTo(LIMIT);
        expect(
          clock.registrations.map((timer) => timer.fired),
          "TURN_LIMIT_RAN_OUT_BEFORE_QUESTION",
        ).toEqual([true]);
        asks.open();
        await waitFor(() => terminal() !== undefined);
        expect(f.clock.abortedAt! <= f.clock.askedAt!).toBe(true);

        // Refused with the drain's reason, never shown, never left pending.
        expect(failures.map((error) => error.message)).toEqual(["Turn timed out"]);
        expect(settlements).toEqual([]);
        expect(
          c.sent.some((frame) => frame.type === requestTypeOf(kind)),
          "LATE_QUESTION_NOT_SHOWN",
        ).toBe(false);
        expect(pendingAsks(host)).toBe(0);
        expect(host.coordinator.askOutcome("req-1")).toMatchObject({
          state: "closed",
          reason: "ended",
        });
        expect(terminal()).toMatchObject({
          outcome: "cancelled",
          outcomeDetail: HOST_TIMEOUT_OUTCOME_DETAIL,
          isError: false,
        });
        await waitFor(() => host.coordinator.running.size === 0);

        // Turn scope stamps the id on every frame; the result type does not declare it.
        const turnId = (terminal() as { turnId?: string }).turnId;
        expect(turnId).toBeString();
        const late = await send(
          answerFrame(kind, { submissionId: "sub-late", turnId, sessionId: "s1" }),
        );
        expect(receipts(late)[0]).toMatchObject({ state: "closed", reason: "ended" });
        expect(settlements).toEqual([]);
      });
    });
  }

  // The remaining cases hold their limit too: none of them may depend on the
  // backend reaching its question before a real limit runs out.
  test("a cancel someone asked for is not reported as a timeout", async () => {
    clock = turnLimitClock(LIMIT);
    const { host, c, failures, terminal } = await started("ask_user", { askAfterMs: 0 });
    const limit = hostLimit(clock, host);
    host.coordinator.cancelTurn(host.coordinator.bySession.get("s1")!, "Cancelled by user");
    await waitFor(() => failures.length === 1 && terminal() !== undefined);
    expect(terminal()!.outcome).toBe("cancelled");
    expect(terminal()!.outcomeDetail).toBeUndefined();
    expect(cancelledStatuses(c.sent).map((f) => f.detail)).toEqual([undefined]);
    expect(limit.fired).toBe(false);
  });

  test("a timely answer is receipt-confirmed and the turn completes without a timeout", async () => {
    clock = turnLimitClock(LIMIT);
    const { host, request, send, settlements, terminal } = await started("ask_user_list", {
      askAfterMs: 0,
    });
    const limit = hostLimit(clock, host);
    const frames = await send(
      answerFrame("ask_user_list", {
        submissionId: "sub-a",
        turnId: request.turnId,
        sessionId: "s1",
      }),
    );
    expect(receipts(frames)[0]).toMatchObject({ state: "accepted", submissionId: "sub-a" });
    await waitFor(() => terminal() !== undefined);
    expect(settlements).toHaveLength(1);
    expect(terminal()).toMatchObject({ outcome: "success" });
    expect(terminal()!.outcomeDetail).toBeUndefined();
    expect(limit.fired).toBe(false);
  });

  /** An accepted answer, then the limit. `beforeAsk` runs once the turn is dispatched. */
  async function answerThenLimit(
    timing: Timing,
    beforeAsk?: (f: Awaited<ReturnType<typeof dispatched>>) => Promise<void>,
  ) {
    clock = turnLimitClock(LIMIT);
    const f = await dispatched("ask_user_rank", { ...timing, answerHoldMs: 5_000 });
    await beforeAsk?.(f);
    const { host, c, send, settlements, failures, terminal } = f;
    await waitFor(() => c.sent.some((frame) => frame.type === "ask_user_rank_request"));
    const request = c.sent.find((frame) => frame.type === "ask_user_rank_request") as {
      turnId: string;
    };
    const answer = () =>
      send(
        answerFrame("ask_user_rank", {
          submissionId: "sub-a",
          turnId: request.turnId,
          sessionId: "s1",
        }),
      );
    expect(receipts(await answer())[0]).toMatchObject({ state: "accepted" });
    hostLimit(clock, host);
    clock.advanceTo(LIMIT);
    expect(
      clock.registrations.map((timer) => timer.fired),
      "RACE_LIMIT_FIRES_AFTER_ACCEPTED_ANSWER",
    ).toEqual([true]);
    await waitFor(() => terminal() !== undefined);
    expect(terminal()).toMatchObject({
      outcome: "cancelled",
      outcomeDetail: HOST_TIMEOUT_OUTCOME_DETAIL,
    });
    // Only the winning outcome settled: the answer, once, and no drain of it.
    expect(settlements).toHaveLength(1);
    expect(failures).toEqual([]);
    expect(host.coordinator.askOutcome("req-1")).toMatchObject({
      state: "accepted",
      submissionId: "sub-a",
    });
    expect(receipts(await answer())[0]).toMatchObject({
      state: "accepted",
      submissionId: "sub-a",
    });
    return f;
  }

  test("an answer that wins the race stays accepted when the limit then ends the turn", async () => {
    await answerThenLimit({ askAfterMs: 0 });
  });

  test("an answer that wins the race stays accepted when the limit ends the turn while an activity write is held (#6797)", async () => {
    const activity = heldActivity();
    try {
      expect(activity.writer.offloop, "ACTIVITY_WRITES_IN_THE_WORKER").toBe(true);
      const { writes } = activity;
      const named = gate();
      const f = await answerThenLimit({ nameWhen: named.opened }, async ({ clock: backend }) => {
        // The backend runs and the opening write has committed, so the turn's
        // next change waits on the store's flush timer. Naming the session
        // then submits it, and that write is held.
        await waitFor(() => writes.settled === 1, "the opening write");
        await waitFor(() => backend.startedAt !== undefined, "the backend");
        await Bun.sleep(0);
        named.open();
        await waitFor(() => writes.started > 1, "a held write");
      });
      expect(writes.settled, "WRITE_HELD_PAST_THE_LIMIT").toBe(1);
      activity.release();
      await waitFor(() => f.host.coordinator.running.size === 0);
    } finally {
      await activity.close();
    }
  });
});

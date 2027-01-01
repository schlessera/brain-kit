// #2853: a journal observation or a scope pause that begins after the bridge's
// `idle()` is a transient hold, not revoked authority. A valid host effect waits
// for it, bounded, and runs after it; nothing commits while it holds; a
// principal that really lost authority still refuses `authority_revoked`.
import { installNativeHostFixtures } from "./helpers/native-host-fixture.js";
import { expect, setSystemTime, test, vi } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createKeyedLock,
  type BackendBridge,
  type BrainApplicationResult,
  type KeyedLock,
} from "@schlessera/brain-ui-sdk/server";
import { boundaryPlanner } from "../src/brain/application.js";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createUiDb } from "../src/db/client.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { runSession } from "../src/ws/run-session.js";
import { WsHost } from "../src/ws/host.js";
import type { TurnJournal } from "../src/brain/turn-journal.js";
import type { TurnScope } from "../src/brain/turn-scope.js";
import type { AuthorityHold } from "../src/brain/authority-hold.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { until } from "../../../tests/helpers/until";
import { hostBrain } from "./helpers/host-brain.js";

const { createFixtureHostBoundary } = installNativeHostFixtures();

/**
 * The journal's hold accounting: a hold counts from the moment it begins and
 * serializes behind earlier ones, and `idle()` waits for the tail, as the real
 * journal's `held()`/`idle()` do. `afterIdle` begins a hold the moment an
 * `idle()` the bridge awaited resolves: the observation a concurrent
 * `tool_result` frame starts in the issue's race.
 */
function holdingJournal() {
  let holds = 0,
    tail: Promise<unknown> = Promise.resolve();
  const idles: number[] = [];
  const state = { afterIdle: undefined as (() => void) | undefined };
  const hold = () => {
    holds++;
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    tail = Promise.all([tail, done]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holds--;
      release();
    };
  };
  const journal = {
    isHeld: () => holds > 0,
    async idle() {
      idles.push(holds);
      let waiting: Promise<unknown>;
      do {
        waiting = tail;
        await waiting;
      } while (waiting !== tail);
      const next = state.afterIdle;
      state.afterIdle = undefined;
      next?.();
    },
    observe: async () => {},
    toolStarted() {},
    toolEnded: async () => {},
    summary: () => ({ state: "unknown" }),
    bindSession: async () => {},
    finish: async () => {},
  };
  return { journal: journal as unknown as TurnJournal, hold, idles, state };
}

function pausableScope() {
  // `whilePaused` counts the checks that saw the pause: the route had an opportunity to commit and declined.
  const state = { paused: false, whilePaused: 0 };
  const scope = {
    isPaused: () => {
      if (state.paused) state.whilePaused++;
      return state.paused;
    },
    toolCall() {},
    bindSession() {},
    async finish() {
      return true;
    },
    close() {},
  };
  return { scope: scope as unknown as TurnScope, state };
}

/** `onLock` runs as a holder's body begins under the shared lock: a hold that begins after the route's entry check. */
async function session(options: {
  journal?: TurnJournal;
  scope?: TurnScope;
  authorized?: () => boolean;
  onLock?: () => void;
  turn: (bridge: BackendBridge, root: string) => Promise<void>;
}) {
  const root = mkdtempSync(join(tmpdir(), "ws-authority-hold-"));
  cpSync(resolve("packages/core/fixtures/corpus"), root, { recursive: true });
  const config = join(root, "brain.config.ts");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(
      '"@schlessera/brain"',
      JSON.stringify(resolve("packages/core/src/index.ts")),
    ),
  );
  const db = createUiDb(":memory:");
  const store = createActivityStore(db, { writer: "authority-hold-test" });
  const stream = createActivityStream(store);
  let failure: unknown;
  const backend = makeFakeBackend({
    id: "pi",
    startTurn: async (req) => {
      try {
        await options.turn(req.bridge, root);
      } catch (error) {
        failure = error;
      }
    },
  });
  backend.brainApplicationPolicy = () => ({
    autoAllowed: ["write"],
    available: ["write"],
    lock: createKeyedLock(),
  });
  const host = new WsHost({
    brainPath: root,
    applicationPlanner: boundaryPlanner(createFixtureHostBoundary({ brainPath: root })),
    registry: createStaticBackendRegistry([backend], "pi"),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: options.authorized ?? (() => true),
    activity: { store, stream, query: () => ({ ok: true, events: [] }) },
    ...(options.journal ? { journal: options.journal } : {}),
    ...(options.scope ? { scope: options.scope } : {}),
  });
  // Host effects take the host's worker lock, whatever lock the backend names.
  const base = host.workerLock;
  (host as { workerLock: KeyedLock }).workerLock = Object.assign(Object.create(base) as KeyedLock, {
    withLock: ((key, body, lockOptions) =>
      base.withLock(
        key,
        async () => {
          options.onLock?.();
          return body();
        },
        lockOptions,
      )) as KeyedLock["withLock"],
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: "odysseus",
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  try {
    const running = runSession(host, { authorization, text: "Repair the raft", attachments: [] });
    authorization.release();
    await running;
    if (failure) throw failure;
  } finally {
    host.close();
    stream.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const raft = (path: string) => ({
  operation: "write" as const,
  path,
  content: "Odysseus lashes the raft.\n",
  expectedBaseHash: null,
});

/**
 * Resolves once the bridge awaits the journal again while a hold is active
 * (the route saw the hold and declined to commit), or once `settled` says the
 * effect already answered.
 */
async function waitingOn(idles: number[], seen: number, settled: () => boolean) {
  await until(
    () => settled() || idles.slice(seen).some((holds) => holds > 0),
    "bridge to await journal under hold or settle",
  );
}

test("a write overlapping a journal observation that began after idle() waits and commits after it (#2853)", async () => {
  const { journal, hold, idles, state } = holdingJournal();
  let result: BrainApplicationResult | undefined;
  await session({
    journal,
    turn: async (bridge, root) => {
      let release: (() => void) | undefined;
      state.afterIdle = () => {
        release = hold();
      };
      const seen = idles.length;
      const pending = bridge.applyBrain!(raft("notes/held-raft.md")).then((value) => {
        result = value;
        return value;
      });
      await waitingOn(idles, seen, () => result !== undefined);
      expect(release, "AUTHORITY_HOLD_BEGAN_AFTER_IDLE").toBeDefined();
      expect(
        existsSync(join(root, "notes/held-raft.md")),
        "AUTHORITY_HOLD_NOTHING_COMMITS_WHILE_JOURNAL_HOLDS",
      ).toBe(false);
      expect(result, "AUTHORITY_HOLD_WRITE_NOT_REFUSED_WHILE_HELD").toBeUndefined();
      expect(
        idles.slice(seen).some((holds) => holds > 0),
        "AUTHORITY_HOLD_ROUTE_WAITS_ON_JOURNAL",
      ).toBe(true);
      release!();
      const settled = await pending;
      expect(settled, "AUTHORITY_HOLD_WRITE_COMMITS_AFTER_HOLD").toMatchObject({ ok: true });
      expect(readFileSync(join(root, "notes/held-raft.md"), "utf8")).toBe(
        "Odysseus lashes the raft.\n",
      );
    },
  });
  expect(result?.ok).toBe(true);
});

test("a write overlapping a scope pause waits and commits once the pause is answered (#2853)", async () => {
  const { journal, state: journalState } = holdingJournal();
  const { scope, state } = pausableScope();
  let result: BrainApplicationResult | undefined;
  await session({
    journal,
    scope,
    turn: async (bridge, root) => {
      journalState.afterIdle = () => {
        state.paused = true;
      };
      const pending = bridge.applyBrain!(raft("notes/paused-raft.md")).then((value) => {
        result = value;
        return value;
      });
      // A pause has no event; the route rechecks it. Two checks that saw it
      // mean the route waited through one recheck and still did not commit.
      await until(
        () => state.whilePaused >= 2 || result !== undefined,
        "route to recheck scope pause",
        1_000,
      );
      expect(
        existsSync(join(root, "notes/paused-raft.md")),
        "AUTHORITY_PAUSE_NOTHING_COMMITS_WHILE_PAUSED",
      ).toBe(false);
      expect(result, "AUTHORITY_PAUSE_WRITE_NOT_REFUSED_WHILE_PAUSED").toBeUndefined();
      expect(state.whilePaused, "AUTHORITY_PAUSE_ROUTE_RECHECKS").toBeGreaterThanOrEqual(2);
      state.paused = false;
      expect(await pending, "AUTHORITY_PAUSE_WRITE_COMMITS_AFTER_PAUSE").toMatchObject({
        ok: true,
      });
      expect(existsSync(join(root, "notes/paused-raft.md"))).toBe(true);
    },
  });
  expect(result?.ok).toBe(true);
});

test("a principal that really lost authority during a journal hold still refuses authority_revoked at once (#2853)", async () => {
  const { journal, hold, idles, state } = holdingJournal();
  let authorized = true,
    release: (() => void) | undefined,
    heldAtAnswer: boolean | undefined;
  await session({
    journal,
    authorized: () => authorized,
    turn: async (bridge, root) => {
      state.afterIdle = () => {
        release = hold();
        authorized = false;
      };
      const seen = idles.length;
      const pending = bridge.applyBrain!(raft("notes/revoked-raft.md")).then((value) => {
        heldAtAnswer = journal.isHeld();
        return value;
      });
      await waitingOn(idles, seen, () => heldAtAnswer !== undefined);
      release!();
      expect(await pending, "AUTHORITY_REVOKED_DURING_HOLD_REFUSES").toMatchObject({
        ok: false,
        code: "authority_revoked",
        changes: [],
      });
      // Refused while the hold was still active: revocation never waits for it.
      expect(heldAtAnswer, "AUTHORITY_REVOKED_REFUSES_WITHOUT_WAITING").toBe(true);
      expect(existsSync(join(root, "notes/revoked-raft.md"))).toBe(false);
    },
  });
});

test("a principal revoked while a write waits on earlier journal work refuses authority_revoked at once (#2853)", async () => {
  const { journal, hold, idles } = holdingJournal();
  let authorized = true,
    heldAtAnswer: boolean | undefined;
  await session({
    journal,
    authorized: () => authorized,
    turn: async (bridge, root) => {
      const release = hold();
      const seen = idles.length;
      const pending = bridge.applyBrain!(raft("notes/idle-revoked-raft.md")).then((value) => {
        heldAtAnswer = journal.isHeld();
        return value;
      });
      await waitingOn(idles, seen, () => heldAtAnswer !== undefined);
      expect(
        idles.slice(seen).some((holds) => holds > 0),
        "AUTHORITY_IDLE_WAIT_BEGAN_HELD",
      ).toBe(true);
      authorized = false;
      // The hold stays: only the recheck can end the wait.
      expect(await pending, "AUTHORITY_REVOKED_DURING_IDLE_REFUSES").toMatchObject({
        ok: false,
        code: "authority_revoked",
        changes: [],
      });
      expect(heldAtAnswer, "AUTHORITY_REVOKED_DURING_IDLE_DOES_NOT_WAIT").toBe(true);
      release();
      expect(existsSync(join(root, "notes/idle-revoked-raft.md"))).toBe(false);
    },
  });
});

test("a parent effect overlapping a journal observation that began after idle() waits rather than refusing (#2853)", async () => {
  const { journal, hold, idles, state } = holdingJournal();
  let outcome: unknown;
  await session({
    journal,
    turn: async (bridge) => {
      let release: (() => void) | undefined;
      state.afterIdle = () => {
        release = hold();
      };
      const seen = idles.length;
      const pending = bridge.queryActivity!({} as never).then(
        (value) => {
          outcome = value;
          return value;
        },
        (error) => {
          outcome = error;
          return error;
        },
      );
      await waitingOn(idles, seen, () => outcome !== undefined);
      expect(outcome, "AUTHORITY_HOLD_PARENT_EFFECT_WAITS").toBeUndefined();
      expect(
        idles.slice(seen).some((holds) => holds > 0),
        "AUTHORITY_HOLD_PARENT_EFFECT_WAITS_ON_JOURNAL",
      ).toBe(true);
      release!();
      expect(await pending, "AUTHORITY_HOLD_PARENT_EFFECT_RUNS_AFTER_HOLD").toEqual({
        ok: true,
        events: [],
      });
    },
  });
});

test.each(["journal", "scope"] as const)(
  "a write whose %s hold begins inside the brain lock waits outside it and commits after (#2853)",
  async (kind) => {
    const { journal, hold, idles } = holdingJournal();
    const { scope, state } = pausableScope();
    let result: BrainApplicationResult | undefined,
      release: (() => void) | undefined,
      locks = 0;
    const onLock = () => {
      if (locks++ > 0) return;
      if (kind === "journal") release = hold();
      else {
        state.paused = true;
        release = () => {
          state.paused = false;
        };
      }
    };
    await session({
      journal,
      scope,
      onLock,
      turn: async (bridge, root) => {
        const seen = idles.length;
        const pending = bridge.applyBrain!(raft(`notes/${kind}-locked-raft.md`)).then((value) => {
          result = value;
          return value;
        });
        // The route met the hold under the lock and is waiting on it again.
        if (kind === "journal") await waitingOn(idles, seen, () => result !== undefined);
        else
          await until(
            () => state.whilePaused >= 2 || result !== undefined,
            "route to recheck locked scope pause",
            1_000,
          );
        expect(locks, "AUTHORITY_LOCKED_HOLD_BEGAN_UNDER_LOCK").toBeGreaterThan(0);
        expect(
          existsSync(join(root, `notes/${kind}-locked-raft.md`)),
          "AUTHORITY_LOCKED_NOTHING_COMMITS_WHILE_HELD",
        ).toBe(false);
        expect(result, "AUTHORITY_LOCKED_WRITE_NOT_REFUSED_WHILE_HELD").toBeUndefined();
        if (kind === "journal")
          expect(
            idles.slice(seen).some((holds) => holds > 0),
            "AUTHORITY_LOCKED_ROUTE_WAITS_ON_JOURNAL",
          ).toBe(true);
        else
          expect(state.whilePaused, "AUTHORITY_LOCKED_ROUTE_RECHECKS_PAUSE").toBeGreaterThanOrEqual(
            2,
          );
        release!();
        expect(await pending, "AUTHORITY_LOCKED_WRITE_COMMITS_AFTER_HOLD").toMatchObject({
          ok: true,
        });
        expect(locks, "AUTHORITY_LOCKED_RETRY_TAKES_THE_LOCK_AGAIN").toBe(2);
        expect(readFileSync(join(root, `notes/${kind}-locked-raft.md`), "utf8")).toBe(
          "Odysseus lashes the raft.\n",
        );
      },
    });
    expect(result?.ok).toBe(true);
  },
);

test("afterHolds skips timer and setImmediate when journal is synchronously idle, and still waits when held", async () => {
  const { spyOn } = await import("bun:test");
  const { createBridgeContext } = await import("../src/ws/bridge-capabilities/context.js");
  const { createTurnJournal } = await import("../src/brain/turn-journal.js");
  const { createNativeJournalFixture } = await import("./helpers/native-journal-fixture.js");
  const { testAuthorization } = await import("./helpers/principal.js");
  const { mkdirSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "ws-afterholds-fastpath-"));
  const brain = join(root, "brain");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(join(brain, "notes/ithaca.md"), "Ithaca\n");
  const dbPath = join(root, "ui.db");
  const db = createUiDb(dbPath);
  const native = createNativeJournalFixture(brain, root);
  const journal = createTurnJournal(db, {
    nativeManager: native.manager,
    brainPath: brain,
    dbPath,
    objectsRoot: join(root, "objects"),
  });
  await journal.ready;
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "pi" })], "pi"),
    catalog: createSessionCatalog(() => db),
    journal,
    isPrincipalAuthorized: () => true,
  });
  const abortController = new AbortController();
  const authorization = testAuthorization("odysseus");
  const turn = {
    principalId: "odysseus",
    authorization,
    sessionId: "ithaca",
    turnId: "turn-fastpath",
    draftId: null,
    providerId: "pi",
    outputSpeed: "standard" as const,
    backend: makeFakeBackend({ id: "pi" }),
    abortController,
    timeoutHandle: setTimeout(() => {}, 0),
    queue: [],
    pendingCancellationPrincipalIds: [],
    cancelled: false,
    lastResult: null,
    startedAt: Date.now(),
  };
  clearTimeout(turn.timeoutHandle);
  let releaseHold: (() => void) | undefined;
  try {
    const ctx = createBridgeContext(host, turn, {
      promptText: "Read",
      backendId: "pi",
      bridgeToolPrefix: "",
    });
    // 1. When journal is synchronously idle, afterHolds skips setTimeout and setImmediate completely.
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    const immediateSpy = spyOn(globalThis, "setImmediate");
    try {
      const value = await ctx.afterHolds(() => "fast-result");
      expect(value).toBe("fast-result");
      expect(timeoutSpy, "AFTER_HOLDS_IDLE_SKIPS_TIMEOUT").not.toHaveBeenCalled();
      expect(immediateSpy, "AFTER_HOLDS_IDLE_SKIPS_SET_IMMEDIATE").not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
      immediateSpy.mockRestore();
    }

    // 2. When a real journal hold is active, afterHolds waits until it clears before running effect.
    let enteredHold!: () => void;
    const holdActive = new Promise<void>((resolve) => {
      enteredHold = resolve;
    });
    const holdTask = journal.observeSettingsPolicy("op-1", async () => {
      enteredHold();
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
    });
    await holdActive;
    let effectRan = false;
    // holds=false tests the journal isIdle() wait path directly without the separate AuthorityHold loop.
    const waited = ctx.afterHolds(() => {
      effectRan = true;
      return "waited-result";
    }, false);
    await Bun.sleep(20);
    expect(effectRan, "AFTER_HOLDS_WAITS_WHILE_JOURNAL_HELD").toBe(false);
    releaseHold?.();
    await holdTask;
    expect(await waited, "AFTER_HOLDS_RUNS_AFTER_JOURNAL_RELEASE").toBe("waited-result");
    expect(effectRan).toBe(true);
  } finally {
    releaseHold?.();
    await host.close();
    await journal.close();
    await native.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// #6074 item 3: `afterHolds`' bound is a product timing. A hold whose recheck runs only once the bound passed, as on a
// stalled event loop, refuses even when that recheck finds it cleared: the effect never starts past its bound, as
// `waitWhile` already answers (#6061 item 7). Controlled time: `Date.now` and the recheck timer are the test's.
test("afterHolds never runs an effect whose hold cleared only once its bound passed, runs one whose hold cleared in time, and refuses one held throughout at its bound (#6074)", async () => {
  const { createBridgeContext } = await import("../src/ws/bridge-capabilities/context.js");
  const { AUTHORITY_HOLD_WAIT_MS, AUTHORITY_RECHECK_MS } =
    await import("../src/brain/authority-hold.js");
  const { testAuthorization } = await import("./helpers/principal.js");
  const db = createUiDb(":memory:");
  let authorized = true;
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "pi" })], "pi"),
    catalog: createSessionCatalog(() => db),
    isPrincipalAuthorized: () => authorized,
  });
  const turn = {
    principalId: "odysseus",
    authorization: testAuthorization("odysseus"),
    sessionId: "ithaca",
    turnId: "turn-afterholds-bound",
    draftId: null,
    providerId: "pi",
    outputSpeed: "standard" as const,
    backend: makeFakeBackend({ id: "pi" }),
    abortController: new AbortController(),
    timeoutHandle: setTimeout(() => {}, 0),
    queue: [],
    pendingCancellationPrincipalIds: [],
    cancelled: false,
    lastResult: null,
    startedAt: Date.now(),
  };
  clearTimeout(turn.timeoutHandle);
  const ctx = createBridgeContext(host, turn, {
    promptText: "Read",
    backendId: "pi",
    bridgeToolPrefix: "",
  });
  /** A fixed number of event-loop turns, which fake timers leave real. */
  const turns = async () => {
    for (let n = 0; n < 10; n++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  /**
   * An effect gated by a hold the test clears, and what it answered so far: `refused` for the wait's own refusal, or
   * the effect's own final check's message. The hold stands only while the principal's authority does, as the bridge's.
   */
  const gated = () => {
    const state = { held: true, ran: 0, answer: "pending" as unknown };
    const hold: AuthorityHold = {
      waitMs: AUTHORITY_HOLD_WAIT_MS,
      active: () => state.held && authorized,
      settled: () => new Promise(() => {}),
    };
    void ctx
      .afterHolds(() => {
        state.ran++;
        ctx.assertAuthority();
        return "applied";
      }, hold)
      .then(
        (value) => {
          state.answer = value;
        },
        (error: Error) => {
          state.answer = /past the wait bound/.test(error.message) ? "refused" : error.message;
        },
      );
    return state;
  };
  const start = Date.now();
  vi.useFakeTimers({ now: start });
  try {
    // The hold clears, but the event loop stalls past the bound before the recheck that would see it runs.
    const late = gated();
    await turns();
    late.held = false;
    setSystemTime(start + AUTHORITY_HOLD_WAIT_MS);
    vi.advanceTimersByTime(AUTHORITY_RECHECK_MS);
    await turns();
    expect([late.answer, late.ran], "AFTER_HOLDS_LATE_RECHECK_REFUSES").toEqual(["refused", 0]);
    // The hold clears and its recheck runs one interval later, well within the bound: the effect runs once.
    const begun = Date.now();
    const inTime = gated();
    await turns();
    inTime.held = false;
    vi.advanceTimersByTime(AUTHORITY_RECHECK_MS);
    await turns();
    expect(Date.now(), "AFTER_HOLDS_RECHECK_RAN_BEFORE_THE_BOUND").toBeLessThan(
      begun + AUTHORITY_HOLD_WAIT_MS,
    );
    expect([inTime.answer, inTime.ran], "AFTER_HOLDS_RECHECK_IN_TIME_RUNS").toEqual(["applied", 1]);
    // Held throughout: still waiting a moment before the bound, refused at it.
    const from = Date.now();
    const held = gated();
    await turns();
    for (let left = AUTHORITY_HOLD_WAIT_MS - 1; left > 0; left -= AUTHORITY_RECHECK_MS) {
      vi.advanceTimersByTime(Math.min(left, AUTHORITY_RECHECK_MS));
      await turns();
    }
    expect(
      [held.answer, held.ran, Date.now() - from],
      "AFTER_HOLDS_HELD_STILL_WAITING_BEFORE_THE_BOUND",
    ).toEqual(["pending", 0, AUTHORITY_HOLD_WAIT_MS - 1]);
    vi.advanceTimersByTime(1);
    await turns();
    expect([held.answer, held.ran], "AFTER_HOLDS_HELD_REFUSED_AT_THE_BOUND").toEqual([
      "refused",
      0,
    ]);
    // Authority lost, found only by a recheck past the bound: the effect's own final check answers it, as revocation
    // during any wait is answered.
    const revokedAt = Date.now();
    const revoked = gated();
    await turns();
    authorized = false;
    setSystemTime(revokedAt + AUTHORITY_HOLD_WAIT_MS);
    vi.advanceTimersByTime(AUTHORITY_RECHECK_MS);
    await turns();
    expect(
      [revoked.answer, revoked.ran],
      "AFTER_HOLDS_LATE_REVOCATION_ANSWERED_BY_THE_EFFECT",
    ).toEqual(["This turn no longer has current principal authority.", 1]);
  } finally {
    vi.useRealTimers();
    setSystemTime();
    await host.close();
    db.close();
  }
});

// #6110 F2: the wait for earlier journal work shares `afterHolds`' bound, and that bound is a product timing too. Work
// still pending at the bound, or found finished only by a recheck past it, refuses as a hold that outlasted the bound,
// and the effect never runs; cancellation and revocation stay with the effect's own final check. Controlled time:
// `Date.now` and the recheck timer are the test's.

/**
 * A bridge context whose host has earlier journal work in flight that holds nothing (`isHeld` is false throughout), on
 * controlled time from `start`. `gated` starts an effect after that work, with the turn's holds (`holds`) or without,
 * and records what it answered so far: `refused` for the wait's own refusal, or the effect's own final check's message.
 * `finish` ends that call's journal work.
 */
async function journalBound() {
  const { createBridgeContext } = await import("../src/ws/bridge-capabilities/context.js");
  const { testAuthorization } = await import("./helpers/principal.js");
  const db = createUiDb(":memory:");
  const authority = { authorized: true };
  let work = Promise.withResolvers<void>();
  const journal = {
    isHeld: () => false,
    idle: () => work.promise,
  } as unknown as TurnJournal;
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "pi" })], "pi"),
    catalog: createSessionCatalog(() => db),
    journal,
    isPrincipalAuthorized: () => authority.authorized,
  });
  const turn = {
    principalId: "odysseus",
    authorization: testAuthorization("odysseus"),
    sessionId: "ithaca",
    turnId: "turn-afterholds-journal-bound",
    draftId: null,
    providerId: "pi",
    outputSpeed: "standard" as const,
    backend: makeFakeBackend({ id: "pi" }),
    abortController: new AbortController(),
    timeoutHandle: setTimeout(() => {}, 0),
    queue: [],
    pendingCancellationPrincipalIds: [],
    cancelled: false,
    lastResult: null,
    startedAt: Date.now(),
  };
  clearTimeout(turn.timeoutHandle);
  const ctx = createBridgeContext(host, turn, {
    promptText: "Read",
    backendId: "pi",
    bridgeToolPrefix: "",
  });
  const start = Date.now();
  vi.useFakeTimers({ now: start });
  const gated = (holds = true) => {
    work = Promise.withResolvers<void>();
    const state = { ran: 0, answer: "pending" as unknown, finish: work.resolve };
    void ctx
      .afterHolds(() => {
        state.ran++;
        ctx.assertAuthority();
        return "applied";
      }, holds)
      .then(
        (value) => {
          state.answer = value;
        },
        (error: Error) => {
          state.answer = /past the wait bound/.test(error.message) ? "refused" : error.message;
        },
      );
    return state;
  };
  return {
    start,
    authority,
    turn,
    gated,
    close: async () => {
      vi.useRealTimers();
      setSystemTime();
      await host.close();
      db.close();
    },
  };
}
/** A fixed number of event-loop turns, which fake timers leave real: the work already woken runs to its next wait. */
async function loopTurns() {
  for (let n = 0; n < 10; n++) await new Promise<void>((resolve) => setImmediate(resolve));
}

for (const holds of [true, false])
  test(`afterHolds${holds ? "" : " without holds"} refuses an effect whose earlier journal work finishes 1 ms past its bound: the effect never runs (#6110)`, async () => {
    const { AUTHORITY_HOLD_WAIT_MS, AUTHORITY_RECHECK_MS } =
      await import("../src/brain/authority-hold.js");
    const bound = await journalBound();
    try {
      const late = bound.gated(holds);
      await loopTurns();
      for (let left = AUTHORITY_HOLD_WAIT_MS - 1; left > 0; left -= AUTHORITY_RECHECK_MS) {
        vi.advanceTimersByTime(Math.min(left, AUTHORITY_RECHECK_MS));
        await loopTurns();
      }
      expect(
        [late.answer, late.ran, Date.now() - bound.start],
        `AFTER_HOLDS_JOURNAL_STILL_WAITING_BEFORE_THE_BOUND ${holds}`,
      ).toEqual(["pending", 0, AUTHORITY_HOLD_WAIT_MS - 1]);
      vi.advanceTimersByTime(2);
      late.finish();
      await loopTurns();
      expect(
        [late.answer, late.ran],
        `AFTER_HOLDS_JOURNAL_IDLE_PAST_THE_BOUND_REFUSES ${holds}`,
      ).toEqual(["refused", 0]);
    } finally {
      await bound.close();
    }
  });

test("afterHolds refuses an effect whose earlier journal work finished, but whose recheck ran only once the bound passed (#6110)", async () => {
  const { AUTHORITY_HOLD_WAIT_MS } = await import("../src/brain/authority-hold.js");
  const bound = await journalBound();
  try {
    // The work finishes, but the event loop stalls past the bound before the recheck that would see it runs.
    const stalled = bound.gated();
    await loopTurns();
    setSystemTime(bound.start + AUTHORITY_HOLD_WAIT_MS);
    stalled.finish();
    await loopTurns();
    expect([stalled.answer, stalled.ran], "AFTER_HOLDS_JOURNAL_LATE_RECHECK_REFUSES").toEqual([
      "refused",
      0,
    ]);
  } finally {
    await bound.close();
  }
});

test("afterHolds runs an effect whose earlier journal work finished well within its bound, once (#6110)", async () => {
  const { AUTHORITY_HOLD_WAIT_MS, AUTHORITY_RECHECK_MS } =
    await import("../src/brain/authority-hold.js");
  const bound = await journalBound();
  try {
    const inTime = bound.gated();
    await loopTurns();
    vi.advanceTimersByTime(AUTHORITY_RECHECK_MS);
    inTime.finish();
    await loopTurns();
    expect(Date.now(), "AFTER_HOLDS_JOURNAL_FINISHED_BEFORE_THE_BOUND").toBeLessThan(
      bound.start + AUTHORITY_HOLD_WAIT_MS,
    );
    expect([inTime.answer, inTime.ran], "AFTER_HOLDS_JOURNAL_IN_TIME_RUNS").toEqual(["applied", 1]);
  } finally {
    await bound.close();
  }
});

for (const stop of ["revoked", "cancelled"] as const)
  test(`afterHolds leaves a turn ${stop} during its journal wait, found only past the bound, to the effect's own final check (#6110)`, async () => {
    const { AUTHORITY_HOLD_WAIT_MS, AUTHORITY_RECHECK_MS } =
      await import("../src/brain/authority-hold.js");
    const bound = await journalBound();
    try {
      const stopped = bound.gated();
      await loopTurns();
      if (stop === "revoked") bound.authority.authorized = false;
      else bound.turn.abortController.abort();
      setSystemTime(bound.start + AUTHORITY_HOLD_WAIT_MS);
      vi.advanceTimersByTime(AUTHORITY_RECHECK_MS);
      await loopTurns();
      expect(
        [stopped.answer, stopped.ran],
        `AFTER_HOLDS_JOURNAL_LATE_${stop.toUpperCase()}_ANSWERED_BY_THE_EFFECT`,
      ).toEqual(["This turn no longer has current principal authority.", 1]);
      stopped.finish();
    } finally {
      await bound.close();
    }
  });

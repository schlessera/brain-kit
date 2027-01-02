/**
 * The capability report keeps availability, guarantee and evidence apart,
 * never turns an unknown into a pass, and never lets a cached pass admit an
 * operation (#3135).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";
import type {
  CapabilityEntry,
  CapabilityId,
  CapabilityReport,
  SystemStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import { WORKER_PIPES_REQUIREMENT } from "@schlessera/brain-host-runtime/internal";
import { hostedCapabilityProbes, workerLimitObservation } from "../src/capabilities/hosted";
import {
  CAPABILITIES,
  CapabilityUnavailableError,
  createCapabilityResolver,
  limitedBy,
  type CapabilityObservation,
  type CapabilityProbe,
  type CapabilityResolver,
} from "../src/capabilities/resolver";
import { CAPTURED, reportedFacts } from "../../ui-react/tests/fixtures/capability-reports";
import { until } from "../../../tests/helpers/until";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { createTestApp } from "./helpers/test-app";

const IDS = Object.keys(CAPABILITIES) as CapabilityId[];
const good: CapabilityObservation = {
  availability: "available",
  strength: "kernel",
  scope: "each task",
  source: "fixture",
};
const open: CapabilityResolver[] = [];
afterEach(async () => {
  for (const resolver of open.splice(0)) await resolver.close();
});

function harness(
  overrides: Partial<Record<CapabilityId, CapabilityProbe>> = {},
  probeTimeoutMs = 20,
) {
  const state = {
    now: Date.parse("2026-07-12T09:00:00Z"),
    brain: "ithaca",
    configuration: "one",
    calls: {} as Partial<Record<CapabilityId, number>>,
  };
  const probes = Object.fromEntries(
    IDS.map((id) => [
      id,
      (signal: AbortSignal) => {
        state.calls[id] = (state.calls[id] ?? 0) + 1;
        return overrides[id]?.(signal) ?? good;
      },
    ]),
  ) as Record<CapabilityId, CapabilityProbe>;
  const resolver = createCapabilityResolver({
    mode: () => ({ mode: "hosted", reason: "fixture" }),
    generation: () => ({ brain: state.brain, configuration: state.configuration }),
    probes,
    now: () => state.now,
    probeTimeoutMs,
  });
  open.push(resolver);
  const entry = (id: CapabilityId) =>
    resolver.report().capabilities.find((item) => item.id === id)!;
  return { state, resolver, entry };
}
const refusal = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error as CapabilityUnavailableError;
  }
  throw new Error("The operation was admitted.");
};

describe("independent facts", () => {
  test("before any probe everything is unknown and nothing is limited", () => {
    const { resolver } = harness();
    const report = resolver.report();
    expect(report.capabilities.map((item) => item.id)).toEqual(IDS);
    expect(new Set(report.capabilities.map((item) => item.availability))).toEqual(
      new Set(["unknown"]),
    );
    expect(report.limited).toEqual({ active: false, capabilityIds: [], asOf: null });
  });

  test("an available capability without protection keeps both facts, and so does a stale one", async () => {
    const { state, resolver, entry } = harness({
      worker_isolation: () => ({
        ...good,
        strength: "none",
        reason: "namespaces_unavailable",
      }),
    });
    await resolver.refresh();
    expect(entry("worker_isolation")).toMatchObject({
      availability: "available",
      guarantee: { strength: "none" },
      evidence: { freshness: "fresh" },
      reason: "namespaces_unavailable",
      remedy: "see_isolation_guide",
    });
    state.now += CAPABILITIES.worker_isolation.freshMs;
    expect(entry("worker_isolation")).toMatchObject({
      availability: "available",
      guarantee: { strength: "none" },
      evidence: { freshness: "stale", observedAt: "2026-07-12T09:00:00.000Z" },
    });
    expect(resolver.report().limited).toEqual({
      active: true,
      capabilityIds: ["worker_isolation"],
      asOf: "2026-07-12T09:00:00.000Z",
    });
  });

  test("one failed capability leaves the others usable", async () => {
    const { resolver, entry } = harness({
      undo: () => Promise.reject(new Error("socket /run/private/manager.sock refused")),
    });
    await resolver.refresh();
    expect(entry("undo")).toMatchObject({ availability: "unknown", reason: "probe_failed" });
    expect((await refusal(resolver.require("undo"))).reason).toBe("probe_failed");
    expect((await resolver.require("browse")).availability).toBe("available");
    // Raw probe output never reaches the report.
    expect(JSON.stringify(resolver.report())).not.toContain("private");
  });

  test("a partly enforced set of limits says which part is missing", () => {
    const observation = workerLimitObservation(
      {
        enforced: [{ limit: "open_files", source: "rlimit", value: 512 }],
        absent: [
          { limit: "data", source: "rlimit", reason: "no prlimit" },
          { limit: "memory", source: "cgroup", reason: "no delegated cgroup" },
        ],
      },
      "rlimit",
    );
    expect(observation).toMatchObject({
      reason: "rlimits_partial",
      scope: "only the limits listed as set",
      limits: [
        { id: "open_files", value: 512, strength: "kernel" },
        { id: "data", value: null, strength: "none" },
      ],
    });
  });
});

test("a hosted worker check that failed on the temporary folder says so, and claims nothing about namespaces (#3140)", async () => {
  const reasons = async (requirement: string) => {
    const probes = hostedCapabilityProbes({
      workerHost: () => ({
        ordinary: {
          available: false,
          requirement,
          checkedAt: "2026-07-12T09:00:00.000Z",
          trigger: "check",
        },
      }),
      nativeReady: async () => {},
      referencePool: null,
      worktrees: false,
      unattended: () => false,
    });
    const answers = await Promise.all(
      (["agent_turns", "voice_tasks", "worker_isolation", "temporary_storage"] as const).map((id) =>
        probes[id](new AbortController().signal),
      ),
    );
    expect(answers.map((answer) => answer.availability)).toEqual(answers.map(() => "unavailable"));
    return answers.map((answer) => answer.reason);
  };
  expect(await reasons(WORKER_PIPES_REQUIREMENT)).toEqual([
    "temporary_folder_unsupported",
    "temporary_folder_unsupported",
    "temporary_folder_unsupported",
    "temporary_folder_unsupported",
  ]);
  expect(await reasons("bubblewrap namespaces failed (No permissions)")).toEqual([
    "namespaces_unavailable",
    "namespaces_unavailable",
    "namespaces_unavailable",
    "temporary_storage_unlimited",
  ]);
});

describe("LIMITED", () => {
  const row = (
    id: CapabilityId,
    availability: CapabilityEntry["availability"],
    strength: CapabilityEntry["guarantee"]["strength"],
  ): CapabilityEntry => ({
    id,
    label: "",
    group: CAPABILITIES[id].group,
    availability,
    guarantee: { strength, scope: "" },
    evidence: { observedAt: "2026-07-12T09:00:00.000Z", source: "", freshness: "fresh" },
    affects: [],
  });
  test.each([
    ["an unavailable workflow", row("undo", "unavailable", "none"), true],
    ["no protection", row("worker_isolation", "available", "none"), true],
    ["a soft protection", row("network_control", "available", "soft"), true],
    ["an unchecked protection", row("credential_separation", "available", "configured"), true],
    ["a workflow turned off on purpose", row("unattended", "disabled", "none"), false],
    ["a protection turned off on purpose", row("network_control", "disabled", "none"), false],
    ["an unknown workflow", row("undo", "unknown", "unknown"), false],
    ["an unknown protection", row("worker_isolation", "unknown", "unknown"), false],
    ["a missing limit", row("resource_limits", "unavailable", "none"), false],
    ["application enforcement", row("network_control", "available", "application"), false],
  ] as const)("%s", (_name, entry, active) => {
    expect(limitedBy([entry])).toEqual({
      active,
      capabilityIds: active ? [entry.id] : [],
      asOf: null,
    });
  });
});

test.each(Object.entries(CAPTURED))(
  "the captured %s report is one the server's own rule could give",
  (_name, captured) => {
    expect(captured.limited).toEqual(limitedBy(captured.capabilities));
  },
);

describe("evidence", () => {
  test("an operation refreshes expired evidence and is refused when the capability is gone", async () => {
    let present = true;
    const { state, resolver, entry } = harness({
      worker_isolation: () =>
        present
          ? good
          : {
              ...good,
              availability: "unavailable",
              strength: "none",
              reason: "namespaces_unavailable",
            },
    });
    await resolver.require("worker_isolation");
    await resolver.require("worker_isolation");
    expect(state.calls.worker_isolation).toBe(1);
    present = false;
    state.now += CAPABILITIES.worker_isolation.freshMs;
    expect(entry("worker_isolation").availability).toBe("available");
    const error = await refusal(resolver.require("worker_isolation"));
    expect(error).toBeInstanceOf(CapabilityUnavailableError);
    expect(error.toRefusal()).toEqual({
      error: "capability_unavailable",
      capabilityId: "worker_isolation",
      reason: "namespaces_unavailable",
      message: "This machine does not let the server isolate an agent.",
      remedy: "see_isolation_guide",
    });
  });

  test("a check that hangs after a pass keeps the facts as stale and admits nothing", async () => {
    let hang = false;
    const { state, resolver, entry } = harness({
      agent_turns: () => (hang ? new Promise(() => {}) : good),
    });
    await resolver.require("agent_turns");
    hang = true;
    state.now += CAPABILITIES.agent_turns.freshMs;
    expect((await refusal(resolver.require("agent_turns"))).reason).toBe("probe_timeout");
    expect(entry("agent_turns")).toMatchObject({
      availability: "available",
      evidence: { freshness: "stale" },
    });
    // A probe that ignores its signal is joined by one more, and never by a third.
    for (let round = 0; round < 3; round++)
      expect((await refusal(resolver.require("agent_turns"))).reason).toBe("probe_timeout");
    expect(state.calls.agent_turns).toBe(3);
  });

  test("a failed Check again makes a recent pass stale instead of keeping it", async () => {
    let broken = false;
    const { resolver, entry } = harness({
      undo: () => (broken ? Promise.reject(new Error("gone")) : good),
    });
    await resolver.refresh();
    broken = true;
    await resolver.refresh({ force: true });
    expect(entry("undo")).toMatchObject({
      availability: "available",
      evidence: { freshness: "stale" },
    });
    expect((await refusal(resolver.require("undo"))).reason).toBe("probe_failed");
  });

  test("a future observation is unknown, for display and for an operation", async () => {
    const { state, resolver, entry } = harness({
      undo: () => ({ ...good, observedAt: Date.parse("2026-07-12T10:00:00Z") }),
    });
    expect((await refusal(resolver.require("undo"))).capabilityId).toBe("undo");
    expect(entry("undo")).toMatchObject({
      availability: "unknown",
      guarantee: { strength: "unknown" },
      evidence: { freshness: "unknown" },
    });
    expect(state.calls.undo).toBe(1);
  });

  test("a changed brain or configuration drops evidence, and a late probe cannot restore it", async () => {
    let answer!: (observation: CapabilityObservation) => void;
    const { state, resolver, entry } = harness({
      undo: () => new Promise((resolve) => (answer = resolve)),
    });
    await resolver.require("browse");
    const pending = resolver.check("undo");
    const old = resolver.report();
    state.brain = "aeaea";
    const next = resolver.report();
    expect(next.identity.brain).not.toBe(old.identity.brain);
    expect(next.generation).toBeGreaterThan(old.generation);
    expect(entry("browse").availability).toBe("unknown");
    answer(good);
    expect((await pending).availability).toBe("unknown");
    expect(entry("undo").availability).toBe("unknown");
    await resolver.require("browse");
    state.configuration = "two";
    expect(entry("browse").availability).toBe("unknown");
  });

  test("a renewed capability is asked again: an older probe neither writes nor answers a waiting operation", async () => {
    const answers: ((observation: CapabilityObservation) => void)[] = [];
    const { state, resolver, entry } = harness({
      agent_turns: () => new Promise((resolve) => answers.push(resolve)),
    });
    await resolver.require("undo");
    const waiting = resolver.check("agent_turns");
    resolver.renew(["agent_turns"]);
    answers[0]!(good);
    // The dropped probe has ended and the new one still runs: the operation waits on.
    await Bun.sleep(1);
    answers[1]!({ ...good, availability: "unavailable", reason: "namespaces_unavailable" });
    expect((await waiting).availability, "RENEWED_PROBE_ANSWERS_THE_WAITING_OPERATION").toBe(
      "unavailable",
    );
    expect(entry("agent_turns")).toMatchObject({
      availability: "unavailable",
      reason: "namespaces_unavailable",
      evidence: { freshness: "fresh" },
    });
    // The recovery too, well inside the window, and nothing else was asked again.
    resolver.renew(["agent_turns"]);
    answers[2]!(good);
    expect((await resolver.require("agent_turns")).availability).toBe("available");
    expect(state.calls).toEqual({ agent_turns: 3, undo: 1 });
  });

  test("a refusal is only ever the operation's own answer, never a cached or an older one", async () => {
    let answer: CapabilityObservation = {
      ...good,
      availability: "unavailable",
      reason: "quota_unavailable",
    };
    let slow: ((observation: CapabilityObservation) => void) | undefined;
    const { state, resolver, entry } = harness({
      undo: () => answer,
      managed_sources: () => answer,
      managed_worktrees: () => answer,
      storage_limits: () => answer,
      browse: () =>
        slow ? answer : new Promise<CapabilityObservation>((resolve) => (slow = resolve)),
    });
    await Promise.all(
      (["undo", "managed_sources", "managed_worktrees", "storage_limits"] as const).map((id) =>
        resolver.check(id),
      ),
    );
    // Joined while it ran: asked before the operation, and refused before the recovery.
    const older = resolver.check("browse"),
      joined = resolver.require("browse");
    slow!(answer);
    answer = good;
    await older;
    expect((await joined).availability, "OLDER_REFUSAL_IS_ASKED_AGAIN").toBe("available");
    expect((await resolver.require("undo")).availability, "CACHED_REFUSAL_IS_ASKED_AGAIN").toBe(
      "available",
    );
    expect(state.calls.undo).toBe(2);
    await resolver.require("managed_worktrees");
    await Bun.sleep(1);
    expect(
      [entry("managed_sources").availability, entry("storage_limits").availability],
      "SHARED_EVIDENCE_IS_ASKED_AGAIN",
    ).toEqual(["available", "available"]);
    expect(state.calls).toMatchObject({ managed_sources: 2, storage_limits: 2 });
    // A real refusal still refuses, after one fresh answer.
    answer = { ...good, availability: "unavailable", reason: "quota_unavailable" };
    state.now += CAPABILITIES.undo.freshMs;
    expect((await refusal(resolver.require("undo"))).reason).toBe("quota_unavailable");
    expect((await refusal(resolver.require("undo"))).reason).toBe("quota_unavailable");
    expect(state.calls.undo).toBe(4);
  });

  /** A check that ends only when the test says so, whatever its signal does: `held[n]` is the n-th. */
  function heldUndo(probeTimeoutMs?: number) {
    const held: PromiseWithResolvers<CapabilityObservation>[] = [];
    const signals: AbortSignal[] = [];
    const at = { hang: true, answer: good };
    const made = harness(
      {
        undo: (signal) => {
          if (!at.hang) return at.answer;
          signals.push(signal);
          held.push(Promise.withResolvers<CapabilityObservation>());
          return held.at(-1)!.promise;
        },
      },
      probeTimeoutMs,
    );
    return { ...made, at, held, signals };
  }
  const refusing: CapabilityObservation = {
    ...good,
    availability: "unavailable",
    reason: "snapshot_unavailable",
  };

  test("an operation that joined a check which timed out asks again, and so does the next one", async () => {
    const { resolver, at, held, signals, state, entry } = heldUndo();
    const older = resolver.check("undo"),
      joined = [resolver.require("undo"), resolver.require("undo")];
    at.hang = false;
    // The timed-out check has been told to stop, but has not returned.
    for (const work of joined)
      expect((await work).availability, "JOINED_TIMEOUT_IS_ASKED_AGAIN").toBe("available");
    await older;
    expect(signals[0]!.aborted).toBe(true);
    expect(state.calls.undo, "JOINED_OPERATIONS_SHARE_ONE_CHECK").toBe(2);
    held[0]!.resolve(refusing);
    await Bun.sleep(1);
    expect(entry("undo"), "LATE_ANSWER_WRITES_NOTHING").toMatchObject({
      availability: "available",
      evidence: { freshness: "fresh" },
    });

    state.now += CAPABILITIES.undo.freshMs;
    at.hang = true;
    expect((await resolver.check("undo")).evidence.freshness).toBe("stale");
    at.hang = false;
    expect(
      (await resolver.require("undo")).availability,
      "TIMEOUT_JUST_BEFORE_IS_ASKED_AGAIN",
    ).toBe("available");
    held[1]!.reject(new Error("aborted"));
    await Bun.sleep(1);
    expect(entry("undo").evidence.freshness, "LATE_FAILURE_WRITES_NOTHING").toBe("fresh");
    expect(state.calls.undo).toBe(4);
  });

  test("Check again after a timed-out check asks anew", async () => {
    const { resolver, at, entry } = heldUndo();
    await resolver.refresh();
    expect(entry("undo").reason).toBe("probe_timeout");
    at.hang = false;
    await resolver.refresh({ force: true });
    expect(entry("undo").availability).toBe("available");
  });

  test("every operation waiting on one older refusal gets a newer answer", async () => {
    const { resolver, at, held, state } = heldUndo();
    const joined = [1, 2, 3].map(() => resolver.require("undo"));
    // The older check began before these: the first of them started it for all.
    const later = resolver.require("undo");
    at.hang = false;
    held[0]!.resolve(refusing);
    const settled = await Promise.allSettled([...joined, later]);
    expect(
      settled.slice(1).map((result) => result.status),
      "NO_WAITER_KEEPS_THE_OLDER_REFUSAL",
    ).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    // The one that started it asked first, so its refusal is its own.
    expect(settled[0]!.status).toBe("rejected");
    expect(state.calls.undo).toBe(2);
  });

  test("a cached refusal is not replaced by the refusal of an older Check again", async () => {
    const { resolver, at, held, state } = heldUndo();
    at.hang = false;
    at.answer = refusing;
    await resolver.check("undo");
    at.hang = true;
    const again = resolver.refresh({ force: true }),
      work = resolver.require("undo");
    at.hang = false;
    at.answer = good;
    held[0]!.resolve(refusing);
    expect((await work).availability, "OLDER_CHECK_AGAIN_IS_NOT_THE_ANSWER").toBe("available");
    await again;
    expect(state.calls.undo).toBe(3);
  });

  test("checks that never return hold at most two places, and one returning frees the next", async () => {
    const { resolver, at, held, state } = heldUndo();
    for (let round = 0; round < 4; round++)
      expect((await refusal(resolver.require("undo"))).reason).toBe("probe_timeout");
    resolver.renew(["undo"]);
    state.configuration = "two";
    await resolver.check("undo");
    expect(state.calls.undo, "UNRETURNED_CHECKS_ARE_BOUNDED").toBe(2);
    // An operation can stop waiting for a place.
    const controller = new AbortController(),
      stopped = resolver.require("undo", controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(stopped.then(() => "admitted")).rejects.toThrow("cancelled");
    // The host works again; the next operation needs only a place.
    at.hang = false;
    const waiting = resolver.require("undo"),
      alongside = resolver.require("undo");
    held[0]!.resolve(refusing);
    expect((await waiting).availability, "A_FREED_PLACE_IS_USED").toBe("available");
    expect((await alongside).availability).toBe("available");
    expect(state.calls.undo).toBe(3);
  });

  test("a burst of renewals ends with an answer asked for after the last of them", async () => {
    const { resolver, at, held, state, entry } = heldUndo();
    at.hang = false;
    at.answer = refusing;
    const work = resolver.require("undo");
    for (let round = 0; round < 5; round++) resolver.renew(["undo"]);
    at.answer = good;
    expect((await work).availability).toBe("available");
    expect(entry("undo").availability, "THE_LAST_RENEWAL_IS_ANSWERED").toBe("available");
    expect(held).toHaveLength(0);
    expect(state.calls.undo).toBeLessThan(6);
    // Also when nobody waits for it.
    at.answer = refusing;
    for (let round = 0; round < 5; round++) resolver.renew(["undo"]);
    await Bun.sleep(1);
    expect(entry("undo").availability, "A_RENEWAL_NEEDS_NO_WAITER").toBe("unavailable");
  });

  test("closing ends the wait for a place and starts nothing", async () => {
    // With a limit longer than this test may take, only closing can end the wait.
    const { resolver, at, held, state } = heldUndo(600_000);
    // The third finds both places taken.
    for (let round = 0; round < 3; round++) resolver.renew(["undo"]);
    expect(state.calls.undo).toBe(2);
    const waiting = refusal(resolver.require("undo"));
    let closed = false;
    const closing = resolver.close().then(() => (closed = true));
    at.hang = false;
    await waiting;
    expect(closed, "CLOSE_WAITS_FOR_EVERY_UNRETURNED_CHECK").toBe(false);
    for (const one of held) one.resolve(good);
    await closing;
    await refusal(resolver.require("undo"));
    expect(state.calls.undo).toBe(2);
  });

  test("a native manager that recovers is used by the operation that met its hang", async () => {
    const root = mkdtempSync(join(tmpdir(), "odysseus-manager-")),
      requests: string[] = [];
    let hang = true;
    const server = Bun.serve({
      unix: join(root, "manager.sock"),
      async fetch(request) {
        requests.push(((await request.json()) as { operation: string }).operation);
        if (hang) await new Promise(() => {});
        return Response.json({ qualified: true, refusal: null, accounting: null });
      },
    });
    try {
      const client = createNativeBrainManagerClient({ socketPath: join(root, "manager.sock") });
      const probes = hostedCapabilityProbes({
        workerHost: () => undefined,
        nativeReady: async () => {},
        referencePool: (signal) => client.poolStatus(signal),
        worktrees: true,
        unattended: () => false,
      });
      // The production limit: nothing here depends on how long two seconds are.
      const make = () => {
        const resolver = createCapabilityResolver({
          mode: () => ({ mode: "hosted", reason: "fixture" }),
          generation: () => ({ brain: "ithaca", configuration: "one" }),
          probes,
        });
        open.push(resolver);
        return resolver;
      };
      const before = make(),
        after = make();
      const older = before.check("managed_sources"),
        joined = before.require("managed_sources"),
        timedOut = after.check("managed_worktrees");
      await until(
        () => requests.length === 2,
        () => `both checks to reach the manager: ${requests}`,
        watchdogMs(10_000),
      );
      hang = false;
      expect((await timedOut).reason).toBe("probe_timeout");
      expect((await after.require("managed_worktrees")).availability, "ASKED_JUST_AFTER").toBe(
        "available",
      );
      expect((await joined).availability, "JOINED_BEFORE").toBe("available");
      await older;
      expect(new Set(requests)).toEqual(new Set(["poolStatus"]));
    } finally {
      await server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("two applications share neither evidence nor identity", async () => {
    const one = harness(),
      two = harness();
    await one.resolver.refresh();
    expect(two.entry("browse").availability).toBe("unknown");
    expect(two.resolver.report().identity.app).not.toBe(one.resolver.report().identity.app);
  });

  test("a cancelled operation stops waiting, and a failed check is not repeated by every read", async () => {
    const { state, resolver } = harness({ undo: () => new Promise(() => {}) });
    const controller = new AbortController();
    const waiting = resolver.require("undo", controller.signal);
    controller.abort(new Error("cancelled"));
    expect((await refusal(waiting)).message).toBe("cancelled");
    await resolver.refresh();
    await resolver.refresh();
    expect(state.calls.undo).toBe(1);
  });
});

describe("the protected status", () => {
  test("carries the report beside the worker host status; public health does not", async () => {
    const t = await createTestApp();
    try {
      await t.fetch("/api/status/worker-host", { method: "POST" });
      const status = (await (await t.fetch("/api/status")).json()) as SystemStatus;
      const report = status.capabilityReport!;
      expect(report.mode).toBe("hosted");
      expect(report.capabilities.map((item) => item.id)).toEqual(IDS);
      const isolation = report.capabilities.find((item) => item.id === "worker_isolation")!;
      expect(isolation.availability).toBe(
        status.runtime!.workerHost!.ordinary!.available ? "available" : "unavailable",
      );
      expect(report.limited.capabilityIds).toContain("network_control");
      // The interface's captured report still says what this server says (#3139).
      const rows = (from: CapabilityReport) =>
        from.capabilities.map(({ id, label, group }) => ({ id, label, group }));
      expect(rows(CAPTURED.hosted), "CAPTURED_REPORT_IS_CURRENT").toEqual(rows(report));
      const machine: CapabilityId[] =
        isolation.availability === "available"
          ? []
          : ["agent_turns", "voice_tasks", "worker_isolation", "temporary_storage"];
      expect(reportedFacts(CAPTURED.hosted, machine), "CAPTURED_FACTS_ARE_THE_SERVERS").toEqual(
        reportedFacts(report, machine),
      );
      const text = JSON.stringify(report);
      expect(text).not.toContain(t.brainPath);
      expect(text).not.toContain(".sock");
      expect(await (await t.fetch("/api/health")).text()).not.toContain("capabilit");
    } finally {
      await t.teardown();
    }
  });
});

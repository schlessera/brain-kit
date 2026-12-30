/**
 * The one resolver behind the capability report, its recheck and operation
 * admission (#3135, docs/decisions/local-capability-report.md).
 *
 * Display reads the cache and never waits for a probe. An operation calls
 * `require`, which refreshes the evidence it needs and refuses unless that
 * evidence is fresh. It is asked after the operation's own live checks, never
 * instead of one. It is refused only on a check that began after it asked, or
 * when none could begin within the limit: a cached refusal, or the end of an
 * older check, says what was true and never keeps out an operation that would
 * now pass. The cache belongs to one application, brain and
 * configuration generation: a change in any of them drops it, and a probe that
 * started before the change cannot write to what follows. A live check that
 * finds something newer renews the entries it decides (`renew`).
 */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";

import {
  CAPABILITY_REASONS,
  type CapabilityEntry,
  type CapabilityGroup,
  type CapabilityId,
  type CapabilityLimit,
  type CapabilityMode,
  type CapabilityOperation,
  type CapabilityReason,
  type CapabilityRefusal,
  type CapabilityReport,
  type EvidenceFreshness,
  type GuaranteeStrength,
} from "@schlessera/brain-ui-sdk/protocol";

import type { Principal } from "../db/principals.js";

/** One probe's answer. It is a fact about now, or about `observedAt` when it reports an earlier one. */
export interface CapabilityObservation {
  availability: "available" | "unavailable" | "disabled" | "unknown";
  strength: GuaranteeStrength;
  scope: string;
  source: string;
  reason?: CapabilityReason;
  /** Epoch ms of the underlying observation; the probe's own completion by default. */
  observedAt?: number;
  limits?: readonly Omit<CapabilityLimit, "observedAt">[];
}
export type CapabilityProbe = (
  signal: AbortSignal,
) => CapabilityObservation | Promise<CapabilityObservation>;

interface CapabilityDefinition {
  label: string;
  group: CapabilityGroup;
  affects: CapabilityOperation[];
  freshMs: number;
  /** The guarantee this protection is measured against for LIMITED. */
  baseline?: "kernel" | "application";
}

const SHORT = 60_000,
  LONG = 5 * 60_000;
/** Ids, wording and windows as docs/local-development.md#capabilities lists them. */
export const CAPABILITIES: Readonly<Record<CapabilityId, CapabilityDefinition>> = {
  browse: {
    label: "Browse files and past sessions",
    group: "can_do",
    affects: ["files"],
    freshMs: LONG,
  },
  repository_code: {
    label: "Use search, modules and the brain's configuration",
    group: "can_do",
    affects: ["search"],
    freshMs: SHORT,
  },
  agent_turns: { label: "Chat with an agent", group: "can_do", affects: ["chat"], freshMs: SHORT },
  voice_tasks: {
    label: "Ask for work in a live conversation",
    group: "can_do",
    affects: ["voice"],
    freshMs: SHORT,
  },
  undo: { label: "Undo agent changes", group: "can_do", affects: ["undo"], freshMs: LONG },
  managed_sources: {
    label: "Use managed sources",
    group: "can_do",
    affects: ["workspace"],
    freshMs: LONG,
  },
  managed_worktrees: {
    label: "Use managed worktrees",
    group: "can_do",
    affects: ["workspace"],
    freshMs: LONG,
  },
  unattended: {
    label: "Run scheduled and queued work",
    group: "can_do",
    affects: ["schedules"],
    freshMs: LONG,
  },
  worker_isolation: {
    label: "Agent isolation",
    group: "protection",
    affects: ["chat", "voice"],
    freshMs: SHORT,
    baseline: "kernel",
  },
  network_control: {
    label: "Network control",
    group: "protection",
    affects: ["chat", "voice"],
    freshMs: SHORT,
    baseline: "application",
  },
  credential_separation: {
    label: "Credential separation",
    group: "protection",
    affects: ["chat", "voice"],
    freshMs: SHORT,
    baseline: "application",
  },
  resource_limits: {
    label: "Memory, CPU and process limits for a task",
    group: "limit",
    affects: ["chat", "voice"],
    freshMs: SHORT,
  },
  process_limits: {
    label: "Limits on each process",
    group: "limit",
    affects: ["chat", "voice"],
    freshMs: SHORT,
  },
  temporary_storage: {
    label: "Temporary storage limit",
    group: "limit",
    affects: ["chat", "voice"],
    freshMs: SHORT,
  },
  storage_limits: { label: "Disk limits", group: "limit", affects: ["workspace"], freshMs: LONG },
  spending_limits: {
    label: "Spending limits",
    group: "limit",
    affects: ["chat", "voice"],
    freshMs: LONG,
  },
};
const IDS = Object.keys(CAPABILITIES) as CapabilityId[];
/** What the managed storage's status decides: when an operation finds one changed, the others are asked again. */
const STORAGE_EVIDENCE: readonly CapabilityId[] = [
  "managed_sources",
  "managed_worktrees",
  "storage_limits",
];

/** An operation was refused before any effect, for a reason the report also gives. */
export class CapabilityUnavailableError extends Error {
  readonly code = "capability_unavailable";
  constructor(
    readonly capabilityId: CapabilityId,
    readonly reason: CapabilityReason,
    /** What exactly was refused, for the person who asked. The typed refusal does not carry it. */
    detail?: string,
  ) {
    super([CAPABILITY_REASONS[reason].message, detail].filter(Boolean).join(" "));
    this.name = "CapabilityUnavailableError";
  }
  toRefusal(): CapabilityRefusal {
    const { message, remedy } = CAPABILITY_REASONS[this.reason];
    return {
      error: this.code,
      capabilityId: this.capabilityId,
      reason: this.reason,
      message,
      ...(remedy ? { remedy } : {}),
    };
  }
}

/** A timed-out probe may ignore its signal. One such keeps no operation waiting; more are not piled up. */
const MAX_UNRETURNED = 2;

interface Cached {
  observation: CapabilityObservation;
  observedAt: number;
  attemptedAt: number;
  /** The number of the check that said this last, a failed attempt included. */
  by: number;
  /** A later attempt to confirm this observation did not succeed. */
  unconfirmed?: "probe_timeout" | "probe_failed";
}

const WEAK: ReadonlySet<GuaranteeStrength> = new Set(["none", "soft", "configured"]);

/** Which entries make the report LIMITED. Unknown and intentionally disabled facts never do. */
export function limitedBy(entries: readonly CapabilityEntry[]): CapabilityReport["limited"] {
  const triggers = entries.filter((entry) =>
    entry.group === "can_do"
      ? entry.availability === "unavailable"
      : entry.group === "protection" &&
        entry.availability !== "disabled" &&
        CAPABILITIES[entry.id].baseline !== undefined &&
        WEAK.has(entry.guarantee.strength),
  );
  const aged = triggers
    .filter((entry) => entry.evidence.freshness !== "fresh")
    .map((entry) => entry.evidence.observedAt)
    .filter((at) => at !== null)
    .sort();
  return {
    active: triggers.length > 0,
    capabilityIds: triggers.map((entry) => entry.id),
    asOf: aged[0] ?? null,
  };
}

/** An opaque stand-in for a value a report must not carry. */
const opaque = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

/**
 * Which directory the brain path names now: its resolved path, device and
 * inode. A replaced directory is another brain, whatever its path.
 */
export function brainDirectoryIdentity(brainPath: string): string {
  try {
    const path = realpathSync(brainPath),
      { dev, ino } = statSync(path, { bigint: true });
    return `${path}\0${dev}:${ino}`;
  } catch {
    return "missing";
  }
}

/** Whose report it is. The epoch changes when the same person signs in again. */
export function capabilityAccount(principal: Principal | undefined): { id: string; epoch: string } {
  return {
    id: principal?.id ?? "",
    epoch: principal ? `${principal.id}\0${principal.createdAt}\0${principal.credentialId}` : "",
  };
}

interface CapabilityResolverOptions {
  mode: () => { mode: CapabilityMode; reason: string };
  /** Names the brain and everything configured that a probe's answer depends on. Read on every use. */
  generation: () => { brain: string; configuration: string };
  probes: Readonly<Record<CapabilityId, CapabilityProbe>>;
  now?: () => number;
  /** How long one probe may take before its answer is unknown. */
  probeTimeoutMs?: number;
}

export interface CapabilityResolver {
  /** The cached facts. Never probes. */
  report(account?: { id: string; epoch: string }): CapabilityReport;
  /** Probe whatever has expired, or everything when `force`. Never rejects. */
  refresh(options?: { force?: boolean; signal?: AbortSignal }): Promise<void>;
  /** The entry for an operation, its evidence refreshed first when it is not fresh. */
  check(id: CapabilityId, signal?: AbortSignal): Promise<CapabilityEntry>;
  /** `check`, refusing unless the capability is available on fresh evidence. A refusal is never a cached one. */
  require(id: CapabilityId, signal?: AbortSignal): Promise<CapabilityEntry>;
  /** Newer facts exist for these: drop their evidence, abandon their running probes and ask again at once. */
  renew(ids: readonly CapabilityId[]): void;
  /** Drop all evidence, such as after an observed change to the environment. */
  invalidate(): void;
  /** Cancel running probes and wait for those that honour it. */
  close(): Promise<void>;
}

/** `CapabilityResolver.require`, as an operation's owner receives it. */
export type RequireCapability = (id: CapabilityId, signal?: AbortSignal) => Promise<unknown>;

export function createCapabilityResolver(options: CapabilityResolverOptions): CapabilityResolver {
  const now = options.now ?? Date.now,
    timeoutMs = options.probeTimeoutMs ?? 2_000,
    app = randomUUID();
  const cache = new Map<CapabilityId, Cached>();
  let key = "",
    generation = 0,
    lastFacts = "";
  let closed = false;
  // The one probe per capability whose answer counts, and how many are behind it.
  const running = new Map<
    CapabilityId,
    { answered: Promise<void>; abandon: () => void; over: boolean }
  >();
  /** Probes that have not returned, the timed-out and abandoned ones included. */
  const unreturned = new Map<CapabilityId, Set<Promise<void>>>();
  /** The one check per capability that waits for a place among those. */
  const queued = new Map<CapabilityId, { answered: Promise<void>; abandon: () => void }>();
  /** Numbers the checks in the order they were asked for, so an operation can tell an older answer from its own. */
  let asked = 0;

  /** Forget what is known or being asked about one capability. A running probe can no longer write. */
  const drop = (id: CapabilityId) => {
    cache.delete(id);
    const active = running.get(id);
    running.delete(id);
    active?.abandon();
    const waiting = queued.get(id);
    queued.delete(id);
    waiting?.abandon();
  };
  const reset = () => IDS.forEach(drop);
  const current = () => {
    const { brain, configuration } = options.generation();
    const next = JSON.stringify([options.mode().mode, brain, configuration]);
    if (key && next !== key) reset();
    key = next;
    return brain;
  };
  const freshness = (id: CapabilityId, cached: Cached | undefined): EvidenceFreshness => {
    if (!cached || cached.observation.availability === "unknown") return "unknown";
    const age = now() - cached.observedAt;
    if (age < 0) return "unknown";
    return cached.unconfirmed || age >= CAPABILITIES[id].freshMs ? "stale" : "fresh";
  };
  /** Whether a display read should ask again. A failed attempt waits out the window too. */
  const due = (id: CapabilityId) => {
    const cached = cache.get(id),
      age = cached ? now() - cached.attemptedAt : Infinity;
    return age < 0 || age >= CAPABILITIES[id].freshMs;
  };
  const entryOf = (id: CapabilityId): CapabilityEntry => {
    const { label, group, affects } = CAPABILITIES[id],
      cached = cache.get(id),
      fresh = freshness(id, cached);
    // A missing or future-dated observation establishes nothing.
    const known = cached && fresh !== "unknown" ? cached.observation : undefined;
    const reason =
      known?.reason ?? (known ? undefined : (cached?.observation.reason ?? cached?.unconfirmed));
    const remedy = reason && CAPABILITY_REASONS[reason].remedy;
    return {
      id,
      label,
      group,
      availability: known?.availability ?? "unknown",
      guarantee: { strength: known?.strength ?? "unknown", scope: known?.scope ?? "" },
      evidence: {
        observedAt: cached ? new Date(cached.observedAt).toISOString() : null,
        source: cached?.observation.source ?? "",
        freshness: fresh,
      },
      ...(reason ? { reason } : {}),
      ...(remedy ? { remedy } : {}),
      affects: [...affects],
    };
  };

  const failed = (id: CapabilityId, by: number, reason: "probe_timeout" | "probe_failed") => {
    const previous = cache.get(id),
      at = now();
    if (previous && previous.observation.availability !== "unknown") {
      previous.unconfirmed = reason;
      previous.attemptedAt = at;
      previous.by = by;
      return;
    }
    cache.set(id, {
      observedAt: at,
      attemptedAt: at,
      by,
      unconfirmed: reason,
      observation: {
        availability: "unknown",
        strength: "unknown",
        scope: "",
        source: "check",
        reason,
      },
    });
  };

  /** Join the running probe, or start one. One that timed out is over: it is not joined, even while it unwinds. */
  function probe(id: CapabilityId): Promise<void> {
    const active = running.get(id);
    if (active && !active.over) return active.answered;
    const places = unreturned.get(id) ?? new Set();
    unreturned.set(id, places);
    if (places.size >= MAX_UNRETURNED) return queue(id, places);
    const by = ++asked,
      owner = new AbortController(),
      controller = new AbortController(),
      cancel = () => controller.abort(owner.signal.reason);
    owner.signal.addEventListener("abort", cancel, { once: true });
    const own = {
      answered: Promise.resolve(),
      abandon: () => owner.abort(new Error("The capability evidence was dropped.")),
      over: false,
    };
    const counts = () => !own.over && !owner.signal.aborted;
    const settled = (async () => {
      try {
        const observation = await options.probes[id](controller.signal);
        if (!counts()) return;
        const at = now();
        cache.set(id, {
          observation,
          observedAt: observation.observedAt ?? at,
          attemptedAt: at,
          by,
        });
      } catch {
        if (counts()) failed(id, by, "probe_failed");
      } finally {
        owner.signal.removeEventListener("abort", cancel);
      }
    })();
    own.answered = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        failed(id, by, "probe_timeout");
        own.over = true;
        controller.abort(new Error("The capability check timed out."));
        resolve();
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        own.over = true;
        resolve();
      };
      owner.signal.addEventListener("abort", done, { once: true });
      void settled.then(() => {
        owner.signal.removeEventListener("abort", done);
        done();
      });
    });
    running.set(id, own);
    const returned = settled.then(() => {
      places.delete(returned);
      if (running.get(id) === own) running.delete(id);
    });
    places.add(returned);
    return own.answered;
  }

  /** Every place is held by a probe that has not returned: wait one limit for one to do so, then probe. */
  function queue(id: CapabilityId, places: ReadonlySet<Promise<void>>): Promise<void> {
    const waiting = queued.get(id);
    if (waiting) return waiting.answered;
    const by = ++asked;
    let abandon!: () => void, timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<false>((resolve) => {
      abandon = () => resolve(false);
      timer = setTimeout(abandon, timeoutMs);
    });
    const own = {
      abandon,
      answered: Promise.race([stopped, ...[...places].map((one) => one.then(() => true))]).then(
        (free) => {
          clearTimeout(timer);
          if (queued.get(id) !== own) return;
          queued.delete(id);
          if (free) return probe(id);
          failed(id, by, "probe_timeout");
        },
      ),
    };
    queued.set(id, own);
    return own.answered;
  }

  const waitFor = async (work: Promise<unknown>, signal?: AbortSignal) => {
    if (!signal) return void (await work);
    signal.throwIfAborted();
    let abort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([work, aborted]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };

  const check = async (id: CapabilityId, signal?: AbortSignal, again = false) => {
    current();
    while (!closed && (again || freshness(id, cache.get(id)) !== "fresh")) {
      again = false;
      const work = probe(id);
      await waitFor(work, signal);
      // The brain or its configuration may have changed while the probe ran.
      current();
      // A newer probe replaced this one: only its answer counts.
      if (!queued.has(id) && running.get(id)?.over !== false) break;
    }
    return entryOf(id);
  };

  const admits = ({ availability, evidence }: CapabilityEntry) =>
    availability === "available" && evidence.freshness === "fresh";
  const renew = (ids: readonly CapabilityId[]) => {
    if (closed) return;
    current();
    for (const id of ids) {
      drop(id);
      void probe(id);
    }
  };

  return {
    report(account) {
      const brain = current(),
        { mode, reason } = options.mode(),
        capabilities = IDS.map(entryOf),
        limits = IDS.flatMap((id): CapabilityLimit[] => {
          const cached = cache.get(id);
          if (!cached || freshness(id, cached) === "unknown") return [];
          const observedAt = new Date(cached.observedAt).toISOString();
          return (cached.observation.limits ?? []).map((limit) => ({ ...limit, observedAt }));
        }),
        limited = limitedBy(capabilities),
        facts = JSON.stringify([mode, reason, brain, capabilities, limits]);
      if (facts !== lastFacts) {
        generation++;
        lastFacts = facts;
      }
      return {
        mode,
        modeReason: reason,
        generation,
        identity: {
          app,
          brain: opaque(`${app}\0${brain}`),
          account: opaque(`${app}\0${account?.id ?? ""}`),
          authEpoch: opaque(`${app}\0${account?.epoch ?? ""}`),
        },
        limited,
        capabilities,
        limits,
      };
    },
    async refresh({ force = false, signal } = {}) {
      current();
      if (closed) return;
      await waitFor(Promise.all(IDS.filter((id) => force || due(id)).map(probe)), signal).catch(
        () => {},
      );
    },
    check: (id, signal) => check(id, signal),
    async require(id, signal) {
      current();
      const before = entryOf(id).availability,
        since = asked;
      let entry = await check(id, signal);
      // What refused was cached, or asked before this operation: ask now. The first
      // round can join another check that began before it; the second cannot.
      for (let round = 0; round < 2 && !admits(entry); round++) {
        if ((cache.get(id)?.by ?? 0) > since) break;
        entry = await check(id, signal, true);
      }
      if (entry.availability !== before && STORAGE_EVIDENCE.includes(id))
        renew(STORAGE_EVIDENCE.filter((other) => other !== id));
      if (admits(entry)) return entry;
      const unconfirmed = cache.get(id)?.unconfirmed;
      throw new CapabilityUnavailableError(id, unconfirmed ?? entry.reason ?? "probe_failed");
    },
    renew,
    invalidate: reset,
    async close() {
      closed = true;
      const pending = [...unreturned.values()].flatMap((places) => [...places]);
      reset();
      // A probe that ignores its signal is not waited for without bound.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs))),
      ]);
      clearTimeout(timer);
    },
  };
}

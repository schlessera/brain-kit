/**
 * Harness-only per-turn worker-host probe observation and aggregation for
 * `prove-native-host.ts --observation-timing` (#4398). Wraps
 * `workerHostBoundary` without degrading `probeAsync` to synchronous probing,
 * and attributes each real probe to the active turn recorded in `events.jsonl`.
 */
import type {
  WorkerHostProbe,
  WorkerHostProbeOptions,
} from "@schlessera/brain-host-runtime/internal";

export interface WorkerHostProbeBoundary {
  probe(brainPath: string, options?: WorkerHostProbeOptions): WorkerHostProbe;
  probeAsync(brainPath: string, options?: WorkerHostProbeOptions): Promise<WorkerHostProbe>;
}

export interface WorkerHostProbeEvent {
  readonly mode: "async" | "sync";
  readonly turnId: string | null;
  readonly activeTurnIds: readonly string[];
  readonly elapsedMs: number;
  readonly restricted: boolean;
  readonly profile: "governed" | "strict" | null;
  readonly stateBytes: number | null;
  readonly turnTempBytes: number | null;
  readonly ok: boolean;
}

export interface TurnWorkerHostProbeEntry {
  readonly mode: "async" | "sync";
  readonly elapsedMs: number;
  readonly restricted: boolean;
  readonly profile: "governed" | "strict" | null;
  readonly stateBytes: number | null;
  readonly turnTempBytes: number | null;
  readonly ok: boolean;
}

export interface TurnWorkerHostProbeSummary {
  readonly turnId: string;
  readonly count: number;
  readonly totalMs: number;
  readonly probes: readonly TurnWorkerHostProbeEntry[];
}

export interface ObservationWorkerHostProbesSummary {
  readonly backend: "claude" | "pi";
  readonly scenarios: {
    readonly firstAfterStart: TurnWorkerHostProbeSummary | null;
    readonly idleChanges: TurnWorkerHostProbeSummary | null;
    readonly retentionBacklog: TurnWorkerHostProbeSummary | null;
    readonly coldCache?: TurnWorkerHostProbeSummary | null;
  };
  readonly harbour: readonly TurnWorkerHostProbeSummary[];
  readonly warm: readonly TurnWorkerHostProbeSummary[];
  readonly warmCounts: readonly number[];
  readonly warmMedianCount: number | null;
  readonly warmMedianTotalMs: number | null;
  readonly ambiguousTurnProbes: number;
  readonly nonTurnProbes: number;
  readonly totalObservedProbes: number;
}

function summarizeProbe(
  mode: "async" | "sync",
  activeTurnIds: readonly string[],
  elapsedMs: number,
  options: WorkerHostProbeOptions | undefined,
  ok: boolean,
): WorkerHostProbeEvent {
  return {
    mode,
    turnId: activeTurnIds.length === 1 ? activeTurnIds[0]! : null,
    activeTurnIds: [...activeTurnIds],
    elapsedMs,
    restricted: Boolean(options?.restricted),
    profile: options?.profile ?? null,
    stateBytes: options?.stateBytes ?? null,
    turnTempBytes: options?.turnTempBytes ?? null,
    ok,
  };
}

/**
 * Observe every real sync and async worker-host probe while calling the real
 * `probe` and `probeAsync` implementations directly (so `probeAsync` never
 * falls back to synchronous `probe` just because `boundary.probe` is wrapped).
 */
export function instrumentWorkerHostProbes(
  boundary: WorkerHostProbeBoundary,
  real: {
    readonly probe: WorkerHostProbeBoundary["probe"];
    readonly probeAsync: WorkerHostProbeBoundary["probeAsync"];
  },
  getActiveTurnIds: () => readonly string[],
  record: (event: WorkerHostProbeEvent) => void,
  now: () => number = () => performance.now(),
): () => void {
  const prevProbe = boundary.probe;
  const prevProbeAsync = boundary.probeAsync;
  boundary.probe = (brainPath: string, options?: WorkerHostProbeOptions): WorkerHostProbe => {
    const activeTurnIds = [...getActiveTurnIds()];
    const start = now();
    let ok = false;
    try {
      const result = real.probe(brainPath, options);
      ok = result.ok;
      return result;
    } finally {
      record(summarizeProbe("sync", activeTurnIds, Math.max(0, now() - start), options, ok));
    }
  };
  boundary.probeAsync = async (
    brainPath: string,
    options?: WorkerHostProbeOptions,
  ): Promise<WorkerHostProbe> => {
    const activeTurnIds = [...getActiveTurnIds()];
    const start = now();
    let ok = false;
    try {
      const result = await real.probeAsync(brainPath, options);
      ok = result.ok;
      return result;
    } finally {
      record(summarizeProbe("async", activeTurnIds, Math.max(0, now() - start), options, ok));
    }
  };
  return () => {
    boundary.probe = prevProbe;
    boundary.probeAsync = prevProbeAsync;
  };
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Aggregate logged `worker_host_probe` rows into per-turn counts and durations for `observation-timing.json`. */
export function summarizeTurnWorkerHostProbes(
  backend: "claude" | "pi",
  rows: readonly Record<string, unknown>[],
  input: {
    readonly scenarios: {
      readonly firstAfterStart: string | null | undefined;
      readonly idleChanges: string | null | undefined;
      readonly retentionBacklog: string | null | undefined;
      readonly coldCache?: string | null | undefined;
    };
    readonly harbourTurnIds: readonly string[];
    readonly warmTurnIds: readonly string[];
  },
): ObservationWorkerHostProbesSummary {
  const events: WorkerHostProbeEvent[] = rows
    .filter((row) => row.kind === "worker_host_probe")
    .map((row) => ({
      mode: row.mode === "sync" ? "sync" : "async",
      turnId: typeof row.turnId === "string" ? row.turnId : null,
      activeTurnIds: Array.isArray(row.activeTurnIds)
        ? row.activeTurnIds.filter((id): id is string => typeof id === "string")
        : [],
      elapsedMs:
        typeof row.elapsedMs === "number" && Number.isFinite(row.elapsedMs) ? row.elapsedMs : 0,
      restricted: row.restricted === true,
      profile: row.profile === "governed" || row.profile === "strict" ? row.profile : null,
      stateBytes: typeof row.stateBytes === "number" ? row.stateBytes : null,
      turnTempBytes: typeof row.turnTempBytes === "number" ? row.turnTempBytes : null,
      ok: row.ok === true,
    }));

  const byTurn = new Map<string, TurnWorkerHostProbeEntry[]>();
  let ambiguousTurnProbes = 0;
  let nonTurnProbes = 0;
  for (const ev of events) {
    if (ev.turnId !== null) {
      const list = byTurn.get(ev.turnId) ?? [];
      list.push({
        mode: ev.mode,
        elapsedMs: ev.elapsedMs,
        restricted: ev.restricted,
        profile: ev.profile,
        stateBytes: ev.stateBytes,
        turnTempBytes: ev.turnTempBytes,
        ok: ev.ok,
      });
      byTurn.set(ev.turnId, list);
    } else if (ev.activeTurnIds.length > 1) {
      ambiguousTurnProbes++;
    } else {
      nonTurnProbes++;
    }
  }

  const forTurn = (turnId: string | null | undefined): TurnWorkerHostProbeSummary | null => {
    if (!turnId) return null;
    const probes = byTurn.get(turnId) ?? [];
    return {
      turnId,
      count: probes.length,
      totalMs: probes.reduce((sum, entry) => sum + entry.elapsedMs, 0),
      probes,
    };
  };

  const harbour = input.harbourTurnIds
    .map((id) => forTurn(id))
    .filter((entry): entry is TurnWorkerHostProbeSummary => entry !== null);
  const warm = input.warmTurnIds
    .map((id) => forTurn(id))
    .filter((entry): entry is TurnWorkerHostProbeSummary => entry !== null);
  const warmCounts = warm.map((entry) => entry.count);

  return {
    backend,
    scenarios: {
      firstAfterStart: forTurn(input.scenarios.firstAfterStart),
      idleChanges: forTurn(input.scenarios.idleChanges),
      retentionBacklog: forTurn(input.scenarios.retentionBacklog),
      ...(input.scenarios.coldCache !== undefined
        ? { coldCache: forTurn(input.scenarios.coldCache) }
        : {}),
    },
    harbour,
    warm,
    warmCounts,
    warmMedianCount: median(warmCounts),
    warmMedianTotalMs: median(warm.map((entry) => entry.totalMs)),
    ambiguousTurnProbes,
    nonTurnProbes,
    totalObservedProbes: events.length,
  };
}

/** Fail closed if any measured warm/first turn diverged from the expected O1 probe contract. */
export function requireTurnWorkerHostProbeCounts(
  summary: ObservationWorkerHostProbesSummary,
): void {
  if (summary.ambiguousTurnProbes !== 0) {
    throw Error(`OBSERVATION_TIMING_WORKER_HOST_PROBES_AMBIGUOUS ${summary.ambiguousTurnProbes}`);
  }
  const checked: Array<[string, TurnWorkerHostProbeSummary | null]> = [
    ["firstAfterStart", summary.scenarios.firstAfterStart],
    ...summary.warm.map((row, idx): [string, TurnWorkerHostProbeSummary] => [`warm-${idx}`, row]),
  ];
  for (const [label, row] of checked) {
    if (!row) throw Error(`OBSERVATION_TIMING_WORKER_HOST_PROBES_MISSING ${label}`);
    if (row.count !== 2) {
      throw Error(
        `OBSERVATION_TIMING_WORKER_HOST_PROBE_COUNT ${summary.backend} ${label} expected=2 actual=${row.count}`,
      );
    }
    const launchProbe = row.probes[1];
    if (
      summary.backend === "claude" &&
      (!launchProbe ||
        launchProbe.stateBytes === null ||
        launchProbe.turnTempBytes === null ||
        launchProbe.profile === null)
    ) {
      throw Error(
        `OBSERVATION_TIMING_CLAUDE_LAUNCH_PROBE_ALLOWANCES_MISSING ${label} ${JSON.stringify(launchProbe)}`,
      );
    }
  }
}

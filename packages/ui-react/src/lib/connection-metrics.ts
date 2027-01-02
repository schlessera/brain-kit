import {
  advance,
  type ConnectionLogSnapshot,
  type ConnectionLogState,
  type UnseenLoss,
} from "../stores/connection-log.js";

/**
 * What came of a recovery: the time from losing the socket to the session
 * being ready again, never to the socket opening (#577).
 */
type Recovery =
  /** `atLeast`: the loss was not seen, so the count starts where the page could watch. */
  | { state: "measured"; ms: number; background: number; atLeast: boolean }
  /** The session was ready while nobody could watch, so its time is unknown. */
  | { state: "background" }
  /** No readiness was reported for this loss. */
  | { state: "unreported" }
  /** Another session was chosen, or this page closed the connection, first. */
  | { state: "interrupted" }
  /** The session is still catching up, or the socket is still down. */
  | { state: "pending" };

/** One loss of an open socket, and how it ended. Times in millis. */
interface Outage {
  /** When the loss was logged, or null when that lies before the kept events. */
  noticedAt: number | null;
  unseen?: UnseenLoss;
  /** Down while the page was in view. */
  observed: number;
  /** Down while it was hidden or frozen: neither downtime nor uptime. */
  background: number;
  /** Loss to next open, or null when either end is unknown. */
  span: number | null;
  reopened: boolean;
  recovery: Recovery;
}

export interface ConnectionMetrics {
  /** Length of the window, and of its part the kept events cover. */
  windowMs: number;
  coveredMs: number;
  /** Hidden or frozen time in the covered part, outage or not. */
  unobserved: number;
  disconnects: number;
  failedAttempts: number;
  /** The three sums, each on its own. */
  observed: number;
  background: number;
  unseenLosses: number;
  /** Newest last. */
  outages: Outage[];
  /** The newest loss whose recovery is settled. */
  lastRecovery: Recovery | null;
  longestRecovery: Extract<Recovery, { state: "measured" }> | null;
}

interface Running extends Outage {
  lossKnown: boolean;
  elapsed: number;
  elapsedBackground: number;
  /** Where an unseen loss's recovery starts counting: the first time in view. */
  counting: boolean;
}

/**
 * The window's numbers, from the log alone. An interval counts as downtime
 * only while the page could watch it, and nothing is extrapolated over
 * dropped events or an end nobody saw.
 */
export function connectionMetrics(log: ConnectionLogSnapshot, nowMono: number): ConnectionMetrics {
  let state: ConnectionLogState = log.base;
  let mono = log.coveredFrom.mono;
  let unobserved = 0,
    disconnects = 0,
    failedAttempts = 0;
  const outages: Running[] = [];

  const watched = () => !state.hidden && !state.frozen;
  const begin = (noticedAt: number | null, unseen?: UnseenLoss) => {
    const lossKnown = noticedAt !== null && !unseen;
    outages.push({
      noticedAt,
      ...(unseen ? { unseen } : {}),
      observed: 0,
      background: 0,
      span: null,
      reopened: false,
      recovery: { state: "pending" },
      lossKnown,
      elapsed: 0,
      elapsedBackground: 0,
      counting: lossKnown || watched(),
    });
  };
  const pending = () => outages.filter((outage) => outage.recovery.state === "pending");
  const pass = (until: number) => {
    const ms = Math.max(0, until - mono);
    mono = Math.max(mono, until);
    if (!watched()) unobserved += ms;
    const current = outages.at(-1);
    if (state.down && current) current[watched() ? "observed" : "background"] += ms;
    for (const outage of pending()) {
      if (watched()) outage.counting = true;
      if (!outage.counting) continue;
      outage.elapsed += ms;
      if (!watched()) outage.elapsedBackground += ms;
    }
  };

  // The loss itself is older than anything kept, so this one has no start.
  if (state.down) begin(null);
  for (const event of log.events) {
    pass(event.mono);
    if (event.type === "failed") failedAttempts++;
    if (event.type === "closed") {
      disconnects++;
      begin(event.at, event.unseen);
    }
    if (event.type === "open" && state.down) {
      const outage = outages.at(-1)!;
      outage.reopened = true;
      if (outage.lossKnown) outage.span = outage.observed + outage.background;
    }
    if (event.type === "ended" || (event.type === "session" && event.switched))
      for (const outage of pending()) outage.recovery = { state: "interrupted" };
    if (event.type === "session" && event.state === "ready" && state.transport === "open")
      for (const outage of pending())
        outage.recovery = watched()
          ? {
              state: "measured",
              ms: outage.elapsed,
              background: outage.elapsedBackground,
              atLeast: !outage.lossKnown,
            }
          : { state: "background" };
    state = advance(state, event);
  }
  pass(nowMono);
  // An open socket whose session reports nothing gives no recovery to wait for.
  if (!state.down && state.session === "none")
    for (const outage of pending()) outage.recovery = { state: "unreported" };

  const settled = outages.filter((outage) => outage.recovery.state !== "pending");
  let longest: ConnectionMetrics["longestRecovery"] = null;
  for (const { recovery } of settled)
    if (recovery.state === "measured" && recovery.ms > (longest?.ms ?? -1)) longest = recovery;
  return {
    windowMs: Math.max(0, nowMono - log.since.mono),
    coveredMs: Math.max(0, nowMono - log.coveredFrom.mono),
    unobserved,
    disconnects,
    failedAttempts,
    observed: outages.reduce((sum, outage) => sum + outage.observed, 0),
    background: outages.reduce((sum, outage) => sum + outage.background, 0),
    unseenLosses: outages.filter((outage) => outage.unseen).length,
    outages: outages.map(
      ({ noticedAt, unseen, observed, background, span, reopened, recovery }) => ({
        noticedAt,
        ...(unseen ? { unseen } : {}),
        observed,
        background,
        span,
        reopened,
        recovery,
      }),
    ),
    lastRecovery: settled.at(-1)?.recovery ?? null,
    longestRecovery: longest,
  };
}

/** `38s`, `9m 48s`, `6m 05s`, `2h 14m`. Whole seconds, never rounded up. */
export function formatSpan(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(total / 3600),
    minutes = Math.floor(total / 60) % 60;
  if (hours) return `${hours}h ${pad(minutes)}m`;
  return minutes ? `${minutes}m ${pad(total % 60)}s` : `${total}s`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sameSecond = (a: number, b: number) => Math.floor(a / 1000) === Math.floor(b / 1000);
/** `38s`, `≥ 1m 13s`, `9m 48s (6m 05s in background)`. */
export const recoveryFigure = (recovery: Extract<Recovery, { state: "measured" }>) =>
  `${recovery.atLeast ? "≥ " : ""}${formatSpan(recovery.ms)}${
    recovery.background ? ` (${formatSpan(recovery.background)} in background)` : ""
  }`;

/** The window's totals, one line per fact, as the group and the report show them. */
export function totalsCopy(metrics: ConnectionMetrics): {
  counts: string;
  down: string;
  recovery: string;
} {
  const down = [`down ${formatSpan(metrics.observed)} observed`];
  if (metrics.background) down.push(`${formatSpan(metrics.background)} in background`);
  if (metrics.unseenLosses)
    down.push(`${plural(metrics.unseenLosses, "loss", "losses")} not observed`);
  const { lastRecovery: last, longestRecovery: longest } = metrics;
  let recovery = "recovery none to measure";
  if (last?.state === "measured" || (last && longest)) {
    recovery = `recovery last ${last.state === "measured" ? recoveryFigure(last) : "not measured"}`;
    if (longest) recovery += ` · longest ${recoveryFigure(longest)}`;
  } else if (last) recovery = recoveryCopy(last, "from resume");
  else if (metrics.outages.length) recovery = recoveryCopy({ state: "pending" }, "from resume");
  return {
    counts: `${plural(metrics.disconnects, "disconnect")} · ${plural(metrics.failedAttempts, "failed attempt")}`,
    down: down.join(" · "),
    recovery,
  };
}

function recoveryCopy(recovery: Recovery, from: string): string {
  switch (recovery.state) {
    case "measured":
      return [
        `recovery ${recovery.atLeast ? "≥ " : ""}${formatSpan(recovery.ms)}`,
        ...(recovery.background ? [`${formatSpan(recovery.background)} in background`] : []),
        ...(recovery.atLeast ? [`${from}; loss time not observed`] : []),
      ].join(" · ");
    case "background":
      return "recovery not measured · finished in background";
    case "unreported":
      return "recovery not measured (session readiness not reported)";
    case "interrupted":
      return "recovery not measured · session changed or closed first";
    case "pending":
      return "recovery not finished";
  }
}

/** One outage in words. `clock` writes a time of day in the caller's zone. */
export function outageCopy(outage: Outage, clock: (at: number) => string): string[] {
  const { unseen, noticedAt } = outage;
  const lines: string[] = [];
  let from = "from the start of the kept events";
  if (unseen && noticedAt !== null) {
    // Found the moment the page came back, the loss was in the background.
    // Found later, it may have come after the return.
    const away = unseen.resumedAt === null || sameSecond(unseen.resumedAt, noticedAt);
    from = away ? "from resume" : "from when it was noticed";
    lines.push(
      away
        ? `lost while in background (${clock(unseen.from)}–${clock(noticedAt)})`
        : `lost between ${clock(unseen.from)} and ${clock(noticedAt)}`,
    );
  } else if (noticedAt === null) lines.push("lost before the kept events");
  lines.push(
    `down ${formatSpan(outage.observed)} observed${
      outage.background ? ` · ${formatSpan(outage.background)} in background` : ""
    }`,
    outage.span === null
      ? outage.reopened || unseen || noticedAt === null
        ? "span unknown"
        : "not reopened"
      : `span ${formatSpan(outage.span)}`,
    recoveryCopy(outage.recovery, from),
  );
  return lines;
}

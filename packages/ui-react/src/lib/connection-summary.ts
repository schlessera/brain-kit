import type {
  ConnectionEvent,
  ConnectionLogSnapshot,
  HostEvidence,
} from "../stores/connection-log.js";
import { CONNECTION_LIMIT_CLOSE_CODE } from "./connection-issue.js";
import { formatSpan, recoveryFigure, type ConnectionMetrics } from "./connection-metrics.js";

/** The four layers of evidence, each in its own words (#577). */
interface ConnectionRows {
  network: string;
  host: string;
  live: string;
  session: string;
}

interface ConnectionSummary {
  headline: string;
  tone: "teal" | "gold" | "red" | "neutral";
  /** Something is still under way. */
  pulse: boolean;
  action: "retry" | "sign-in" | null;
  help: string | null;
  rows: ConnectionRows;
}

const HOST: Record<HostEvidence, string> = {
  connected: "reachable",
  unreachable: "unreachable",
  forbidden: "refused (403)",
  unauthorized: "sign-in needed (401)",
};

/** Whether the open socket still owes a message or a pong since the page came back (D2). */
function unconfirmed(events: readonly ConnectionEvent[]): boolean {
  const last = events.findLast(({ type }) =>
    ["alive", "open", "closed", "visibility", "lifecycle"].includes(type),
  );
  return last?.type === "visibility" || last?.type === "lifecycle";
}

function rows({ live, host, probing, events }: ConnectionLogSnapshot): ConnectionRows {
  const code = live.lastClose;
  const closed =
    code === CONNECTION_LIMIT_CLOSE_CODE
      ? `closed · host at capacity (${code})`
      : `closed · ${code === null ? "no code reported" : `code ${code}`}`;
  const attempt = live.failures + 1;
  return {
    network: live.online === null ? "not observed" : `says ${live.online ? "online" : "offline"}`,
    host: host ? HOST[host.status] : probing ? "checking…" : "not observed",
    live: {
      idle: "not observed",
      connecting: `connecting${live.down || live.failures ? ` (attempt ${attempt})` : ""}${
        code === null ? "" : ` · last close ${code}`
      }`,
      open: unconfirmed(events) ? "open · not confirmed since this tab came back" : "open",
      closed: live.failures ? `${closed} · attempt ${live.failures} failed` : closed,
    }[live.transport],
    session:
      live.transport !== "open"
        ? "not observed"
        : { none: "not reported", resync: "resynchronising…", ready: "in sync" }[live.session],
  };
}

/** The newest time an event of this kind was logged; before anything kept otherwise. */
const newest = (log: ConnectionLogSnapshot, type: ConnectionEvent["type"]) =>
  log.events.findLast((event) => event.type === type)?.at ?? -Infinity;

/**
 * One line for what the four rows show together. It is never more specific
 * than a row that proves it: an open socket is not a session in sync, a
 * browser hint is not the host's answer, and a loss names no cause.
 */
export function connectionSummary(
  log: ConnectionLogSnapshot,
  metrics: ConnectionMetrics,
): ConnectionSummary {
  const { live, host } = log;
  const say = (
    headline: string,
    tone: ConnectionSummary["tone"],
    rest: Partial<ConnectionSummary> = {},
  ): ConnectionSummary => ({
    headline,
    tone,
    pulse: false,
    action: null,
    help: null,
    ...rest,
    rows: rows(log),
  });

  if (host?.status === "unauthorized")
    return say("Sign-in needed on this device", "gold", { action: "sign-in" });
  if (live.transport === "open") {
    if (unconfirmed(log.events))
      return say("Live connection open · not confirmed since this tab came back", "neutral", {
        pulse: true,
      });
    if (live.session === "none")
      return say("Live connection open · session state not reported", "neutral");
    const outage = metrics.outages.at(-1);
    if (live.session === "resync")
      return say(
        outage?.recovery.state === "pending"
          ? "Reconnected · catching up on the session"
          : "Live connection open · catching up on the session",
        "gold",
        { pulse: true },
      );
    if (live.online === false || host?.status !== "connected")
      return say("Live connection open · session in sync", "neutral");
    return say(
      outage?.recovery.state === "measured"
        ? `Connected · session in sync · back after ${recoveryFigure(outage.recovery)}`
        : "Connected · session in sync",
      "teal",
    );
  }

  const retry = { action: "retry" } as const;
  // The browser's word stands until the host answers after it.
  if (
    live.online === false &&
    !(host && host.status !== "unreachable" && host.at > newest(log, "network"))
  )
    return say("This device is offline", "red", retry);
  if (host?.status === "forbidden")
    return say("The host refused this device's network", "red", {
      help: "Ask whoever runs the host whether this network is allowed.",
    });
  if (live.lastClose === CONNECTION_LIMIT_CLOSE_CODE && host?.status !== "unreachable")
    return say("The host is at its connection limit", "gold", retry);
  if (!live.down && !live.failures)
    return say(
      live.transport === "connecting"
        ? "Opening the live connection"
        : "Live connection not started",
      "neutral",
      { pulse: live.transport === "connecting" },
    );
  // A probe answered before the loss says nothing about the host since.
  const lost = live.down ? Math.max(newest(log, "closed"), log.coveredFrom.at) : log.coveredFrom.at;
  if (host?.status === "connected" && live.failures > 0 && host.at >= lost)
    return say("The host answers, but the live connection doesn't open", "gold", {
      ...retry,
      pulse: true,
    });
  return say("Disconnected · cause not known", "red", retry);
}

/** A time of day in UTC, with its date when that is not the day of `now`. */
export function utcTime(at: number, now: number, seconds = true): string {
  const iso = new Date(at).toISOString();
  const time = iso.slice(11, seconds ? 19 : 16);
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10)
    ? time
    : `${iso.slice(5, 10)} ${time}`;
}

/** The window these figures cover, one line per fact. */
export function windowCopy(
  log: ConnectionLogSnapshot,
  metrics: ConnectionMetrics,
  now: number,
): string[] {
  const lines = [
    `This tab · since ${utcTime(log.since.at, now, false)} UTC (${formatSpan(metrics.windowMs)})`,
    `${metrics.unobserved ? `unobserved ${formatSpan(metrics.unobserved)} · ` : ""}resets on reload`,
  ];
  if (log.dropped)
    lines.push(
      `older events dropped · ${log.events.length} kept · figures since ${utcTime(log.coveredFrom.at, now)} UTC`,
    );
  return lines;
}

interface TimelineEntry {
  key: number;
  at: number;
  /** A stretch nobody could watch: when it ended, or null while it lasts. */
  gap?: { until: number | null; frozen: boolean };
  text: string;
}

function eventCopy(event: ConnectionEvent, openedAt: number | null, report: boolean): string {
  switch (event.type) {
    case "open":
      return "socket open";
    case "failed":
      return `attempt failed${event.code === null ? "" : ` · close ${event.code}`}`;
    case "closed":
      return [
        "socket closed",
        event.code === null ? "no code reported" : `${report ? "close " : ""}${event.code}`,
        // How long it was open is known only when its end was seen.
        ...(event.unseen
          ? [event.unseen.resumedAt === null ? "noticed in background" : "noticed on resume"]
          : openedAt === null
            ? []
            : [`was open ${formatSpan(event.mono - openedAt)}`]),
      ].join(" · ");
    case "ended":
      return "closed by this page";
    case "alive":
      return `socket confirmed by a ${event.via}`;
    case "network":
      return `browser says ${event.online ? "online" : "offline"}`;
    case "host":
      return `host probe · ${HOST[event.status]}`;
    case "session": {
      const state = {
        none: "session state not reported",
        resync: "session resynchronising",
        ready: "session ready",
      }[event.state];
      return event.switched ? `${state} · another session` : state;
    }
    case "error":
      return `error ${event.code}${event.count > 1 ? ` ×${event.count}` : ""}`;
    default:
      return "";
  }
}

/**
 * The kept events, newest first. Time in the background is one entry at its
 * start, whatever hid or froze the page, and events logged meanwhile keep
 * their own places. A `report` names each close code as one, and lists its
 * errors apart.
 */
export function connectionTimeline(log: ConnectionLogSnapshot, report = false): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let { hidden, frozen } = log.base;
  let openedAt: number | null = null;
  let gap: TimelineEntry["gap"];
  const enter = (key: number, at: number) => {
    gap = { until: null, frozen: !hidden };
    entries.push({ key, at, gap, text: "" });
  };
  if (hidden || frozen) enter(0, log.coveredFrom.at);
  for (const event of log.events) {
    if (event.type === "visibility" || event.type === "lifecycle") {
      if (event.type === "visibility") hidden = event.hidden;
      else frozen = event.frozen;
      if (!gap && (hidden || frozen)) enter(event.seq, event.at);
      else if (gap && !hidden && !frozen) {
        gap.until = event.at;
        gap = undefined;
      } else if (gap && hidden) gap.frozen = false;
      continue;
    }
    if (report && event.type === "error") continue;
    entries.push({ key: event.seq, at: event.at, text: eventCopy(event, openedAt, report) });
    if (event.type === "open") openedAt = event.mono;
    if (event.type === "closed" || event.type === "ended") openedAt = null;
  }
  return entries.reverse();
}

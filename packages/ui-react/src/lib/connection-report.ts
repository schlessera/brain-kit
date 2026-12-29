import type { ConnectionLogSnapshot } from "../stores/connection-log.js";
import { buildReport, type HostBuild } from "./build-identity.js";
import { connectionMetrics, formatSpan, outageCopy, totalsCopy } from "./connection-metrics.js";
import { connectionSummary, connectionTimeline, utcTime } from "./connection-summary.js";
import type { SoftwareIdentity } from "./stats/software.js";

/** A finished report. The review shows `text`, and Copy and Download export it. */
export interface ConnectionReport {
  readonly text: string;
  readonly filename: string;
}

/** What the page can tell about its browser without naming the device. */
interface BrowserFacts {
  userAgent: string;
  /** The main pointer is a finger. */
  coarse: boolean;
  /** The screen's shorter side in CSS pixels. */
  shortSide: number;
}

/** Family, major version and form factor: never the user agent itself. */
export function browserCopy({ userAgent, coarse, shortSide }: BrowserFacts): string {
  const major = (pattern: RegExp) => pattern.exec(userAgent)?.[1];
  const families: Array<[string, string | undefined]> = [
    // Every browser on an iPhone or iPad runs the system's engine.
    ["iOS WebKit", major(/\((?:iPhone|iPad|iPod).{0,40}? OS (\d{1,4})/)],
    ["Firefox", major(/Firefox\/(\d{1,4})/)],
    ["Chromium", major(/Chrom(?:e|ium)\/(\d{1,4})/)],
    ["Safari", major(/Version\/(\d{1,4}).* Safari\//)],
  ];
  const [family, version] = families.find(([, version]) => version) ?? ["other"];
  const form = !coarse ? "desktop" : shortSide < 600 ? "phone" : "tablet";
  return `${family}${version ? ` ${version}` : ""} · ${form}`;
}

function browserFacts(): BrowserFacts {
  return {
    userAgent: navigator.userAgent,
    coarse: matchMedia("(pointer: coarse)").matches,
    shortSide: Math.min(screen.width, screen.height),
  };
}

/**
 * The connection report (#1720), built once from an allowlist: this tab's own
 * times, states, close codes, listed error codes, two build identities and
 * the browser's family. The log holds no message, URL or path, and nothing
 * here reads anything else.
 */
export function connectionReport(
  log: ConnectionLogSnapshot,
  now: { at: number; mono: number },
  client: SoftwareIdentity,
  host: HostBuild,
  browser: BrowserFacts = browserFacts(),
): ConnectionReport {
  const metrics = connectionMetrics(log, now.mono);
  const { rows } = connectionSummary(log, metrics);
  const totals = totalsCopy(metrics);
  const time = (at: number) => utcTime(at, now.at);
  const [date, clock] = new Date(now.at).toISOString().split("T") as [string, string];
  const outage = metrics.outages.at(-1);
  const errors = new Map<string, number>();
  for (const event of log.events)
    if (event.type === "error") errors.set(event.code, (errors.get(event.code) ?? 0) + event.count);
  const events = connectionTimeline(log, true).map(({ at, gap, text }) =>
    gap
      ? `${time(at)}  tab ${gap.frozen ? "frozen" : "hidden"} → ${
          gap.until === null ? "now" : `${time(gap.until)} ${gap.frozen ? "resumed" : "visible"}`
        } (not observed)`
      : `${time(at)}  ${text}`,
  );
  const build = buildReport(client, host);
  const row = (label: string, text: string) => `${label.padEnd(18)}${text}`;
  const indent = (lines: string[]) => lines.map((line) => `  ${line}`);

  return {
    filename: `brain-connection-${date}.txt`,
    text: [
      `Brain connection report · ${date} ${clock.slice(0, 5)} UTC`,
      `This tab only · window ${time(log.since.at)}–${time(now.at)} (${formatSpan(metrics.windowMs)})${
        metrics.unobserved ? ` · unobserved ${formatSpan(metrics.unobserved)} (background)` : ""
      }`,
      ...(log.dropped
        ? [
            `Older events dropped · ${log.events.length} kept · figures since ${time(log.coveredFrom.at)}`,
          ]
        : []),
      "Now",
      ...indent([
        row("browser network", rows.network),
        row("host (http)", `${rows.host}${log.host ? ` · checked ${time(log.host.at)}` : ""}`),
        row("live connection", rows.live),
        row("session", rows.session),
      ]),
      "This window",
      ...indent([
        `disconnects ${metrics.disconnects} · failed attempts ${metrics.failedAttempts}`,
        totals.down,
        totals.recovery.replace(/^recovery last/, "recovery (to session ready) last"),
        ...(outage ? [["last loss", ...outageCopy(outage, time)].join(" · ")] : []),
      ]),
      "Events (newest first)",
      ...indent(events.length ? events : ["none recorded"]),
      `Errors seen (codes only): ${
        [...errors].map(([code, count]) => `${code} ×${count}`).join(" · ") || "none"
      }`,
      `Build: tab ${build.tab} · host ${build.host}`,
      `Browser: ${browserCopy(browser)}`,
      "Host: ‹host› (address not included)",
    ].join("\n"),
  };
}

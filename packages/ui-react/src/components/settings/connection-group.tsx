import { Button, InlineToast, StatusDot, Surface, TextButton } from "@schlessera/brain-ui-kit";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { useStore } from "zustand";

import type { HostBuild } from "../../lib/build-identity.js";
import {
  connectionMetrics,
  formatSpan,
  outageCopy,
  totalsCopy,
} from "../../lib/connection-metrics.js";
import {
  connectionSummary,
  connectionTimeline,
  utcTime,
  windowCopy,
} from "../../lib/connection-summary.js";
import { connectionReport, type ConnectionReport } from "../../lib/connection-report.js";
import { CLIENT_RELEASE } from "../../lib/stats/software.js";
import { focusFirst } from "../../lib/destination-start.js";
import { visibleInterval } from "../../lib/visible-interval.js";
import { useBrainUiRoot } from "../../root-context.js";
import { connectionLogOf } from "../../ws-client/connection-log.js";
import { ConnectionReportReview } from "./connection-report-review.js";
import { BuildFooter } from "./build-footer.js";

const readClock = () => ({ at: Date.now(), mono: performance.now() });

/** The time, read every second while the page is in view and `active`. */
function useClock(active: boolean) {
  const [clock, setClock] = useState(readClock);
  useEffect(() => {
    if (!active) return;
    const tick = () => setClock(readClock());
    tick();
    return visibleInterval(tick, 1_000, true);
  }, [active]);
  return clock;
}

/** Facts joined by a middle dot, wrapping between them and never inside a short one. */
function Facts({ text }: { text: string }) {
  return (
    <>
      {text.split(" · ").map((fact, i) => (
        <Fragment key={i}>
          {i ? " " : ""}
          <span className="inline-block max-w-full">
            {i ? "· " : ""}
            {fact}
          </span>
        </Fragment>
      ))}
    </>
  );
}

const ROWS = [
  ["network", "Browser network"],
  ["host", "Host (HTTP)"],
  ["live", "Live connection"],
  ["session", "Session"],
] as const;

/**
 * This device's connection (#1718): what the browser, the host's HTTP answer,
 * the socket and the session each show, and what this tab counted since it
 * opened. The summary line is a live region, so nothing that ticks is in it.
 */
export function ConnectionGroup({ active, host }: { active: boolean; host: HostBuild }) {
  const root = useBrainUiRoot();
  const log = connectionLogOf(root);
  const snapshot = useStore(log.store);
  const clock = useClock(active);
  const [expanded, setExpanded] = useState(false);
  /** How often Clear was pressed on this visit. Its receipt answers the press, not the empty log. */
  const [resets, setResets] = useState(0);
  const [report, setReport] = useState<ConnectionReport | null>(null);
  const line = useRef<HTMLParagraphElement>(null);
  const heading = useId();
  const listId = useId();
  // The banner's Details lands on the summary, once it is drawn.
  const target = useStore(root.stores.ui, (state) => state.settingsTarget);
  useEffect(() => {
    if (!active || target !== "connection") return;
    const frame = requestAnimationFrame(() => {
      if (!focusFirst([line.current])) return;
      line.current?.closest("section")?.scrollIntoView({ block: "start", behavior: "instant" });
      root.stores.ui.setState({ settingsTarget: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, root, target]);
  if (!active) {
    if (resets > 0) setResets(0);
    return null;
  }

  // An event newer than the last tick must not count as time running back.
  const last = snapshot.events.at(-1);
  const now = {
    at: Math.max(clock.at, last?.at ?? 0, snapshot.host?.at ?? 0),
    mono: Math.max(clock.mono, last?.mono ?? 0, snapshot.since.mono),
  };
  const metrics = connectionMetrics(snapshot, now.mono);
  const summary = connectionSummary(snapshot, metrics);
  const totals = totalsCopy(metrics);
  const outage = metrics.outages.at(-1);
  const timeline = expanded ? connectionTimeline(snapshot) : [];
  const time = (at: number) => utcTime(at, now.at);

  return (
    <section
      data-connection-group
      aria-labelledby={heading}
      className="my-5 min-w-0 scroll-mt-4 space-y-3 [overflow-wrap:anywhere]"
    >
      <h4
        id={heading}
        className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
      >
        This device&apos;s connection
      </h4>
      <Surface emphasis="hairline" pad={12}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-4">
          <p
            ref={line}
            role="status"
            tabIndex={-1}
            data-connection-summary
            className="flex min-w-0 flex-[1_1_12rem] items-baseline gap-2 text-sm text-foreground"
          >
            <StatusDot tone={summary.tone} pulse={summary.pulse} size={8} />
            <span className="min-w-0">{summary.headline}</span>
          </p>
          {summary.action === "retry" ? (
            <Button
              label={snapshot.probing ? "Checking…" : "Retry now"}
              tone="quiet"
              size="md"
              block={false}
              reach
              ariaDisabled={snapshot.probing}
              onClick={() => {
                if (log.store.getState().probing) return;
                root.recheckVpn();
                root.connection.reconnectNow();
              }}
            />
          ) : summary.action === "sign-in" ? (
            // The probe's 401 is what opens the sign-in screen, here as after an expiry.
            <Button
              label="Sign in"
              tone="primary"
              size="md"
              block={false}
              reach
              onClick={root.recheckVpn}
            />
          ) : null}
        </div>
        {summary.help ? <p className="mt-2 text-xs text-muted-foreground">{summary.help}</p> : null}
        <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-[11px] leading-5">
          {ROWS.map(([row, label]) => (
            <div key={row} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-foreground" data-connection-row={row}>
                <Facts text={summary.rows[row]} />
                {row === "host" && snapshot.host ? (
                  <>
                    {" "}
                    <span className="inline-block text-muted-foreground">
                      · last checked {formatSpan(now.at - snapshot.host.at)} ago
                    </span>
                  </>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      </Surface>
      <div
        data-connection-totals
        className="space-y-0.5 font-mono text-[11px] leading-5 text-muted-foreground"
      >
        {[
          ...windowCopy(snapshot, metrics, now.at),
          totals.counts,
          totals.down,
          totals.recovery,
        ].map((line, i) => (
          <p key={i}>
            <Facts text={line} />
          </p>
        ))}
        {outage ? (
          <p data-connection-last-loss>
            <Facts text={["last loss", ...outageCopy(outage, time)].join(" · ")} />
          </p>
        ) : null}
      </div>
      <TextButton
        label={`Recent events (${snapshot.events.length})`}
        tone="meta"
        expanded={expanded}
        controls={expanded ? listId : undefined}
        iconEnd={expanded ? "collapse" : "next"}
        onClick={() => setExpanded((open) => !open)}
        style={{ minHeight: 44 }}
      />
      {expanded ? (
        <div id={listId} className="font-mono text-[11px] leading-5 text-muted-foreground">
          <p>{timeline.length ? "newest first · times in UTC" : "nothing recorded yet"}</p>
          {timeline.length ? (
            <ol
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll container needs a keyboard stop.
              tabIndex={0}
              aria-label="Recent connection events"
              className="mt-1 max-h-80 space-y-1 overflow-y-auto"
            >
              {timeline.map(({ key, at, gap, text }) => (
                <li key={key} data-connection-event={gap ? "gap" : "event"}>
                  {gap ? "— " : ""}
                  <time dateTime={new Date(at).toISOString()}>{time(at)}</time>
                  {gap ? (
                    <>
                      –
                      {gap.until === null ? (
                        "now"
                      ) : (
                        <time dateTime={new Date(gap.until).toISOString()}>{time(gap.until)}</time>
                      )}{" "}
                      not observed ({gap.frozen ? "tab frozen" : "tab in background"}) —
                    </>
                  ) : (
                    <span className="text-foreground"> {text}</span>
                  )}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-x-3 gap-y-4 pt-2">
        {["Copy report", "Download report"].map((label) => (
          <Button
            key={label}
            label={label}
            tone="quiet"
            size="md"
            block={false}
            reach
            onClick={() =>
              setReport(
                connectionReport(
                  log.store.getState(),
                  readClock(),
                  { release: CLIENT_RELEASE, sourceCommit: root.config.sourceCommit ?? null },
                  host,
                ),
              )
            }
          />
        ))}
        <Button
          label="Clear"
          ariaLabel="Clear connection counts and events"
          tone="ghost"
          size="md"
          block={false}
          reach
          onClick={() => {
            log.clear();
            setResets((count) => count + 1);
          }}
        />
      </div>
      {resets > 0 ? (
        <InlineToast key={resets} text="Counts reset" target="" effect="" undoLabel="" />
      ) : null}
      <BuildFooter host={host} />
      {report ? <ConnectionReportReview report={report} onClose={() => setReport(null)} /> : null}
    </section>
  );
}

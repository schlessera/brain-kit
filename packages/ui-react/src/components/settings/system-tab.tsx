import type {
  CapabilityEntry,
  CapabilityLimit,
  CapabilityReport,
} from "@schlessera/brain-ui-sdk/protocol";
import { Button, Callout, Placeholder, Surface } from "@schlessera/brain-ui-kit";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { useCapabilityReport } from "../../hooks/use-capability-report.js";
import { useNow } from "../../hooks/use-now.js";
import {
  availabilityWord,
  evidenceWord,
  explanation,
  limitValue,
  MODES,
  reportTime,
  strengthWord,
  type CopyTone,
} from "../../lib/capability-copy.js";
import { focusFirst } from "../../lib/destination-start.js";
import { cn } from "../../lib/utils.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useUIStore } from "../../stores/ui-store.js";
import { SYSTEM_LINK } from "../../hooks/use-system-link.js";
import { Remedy } from "../capability/remedy.js";
import { Prose, WIDE_CONTENT } from "./prose.js";

const INK: Record<CopyTone, string | undefined> = {
  good: "var(--bk-teal-ink)",
  bad: "var(--bk-red-ink)",
  unsure: "var(--bk-gold-ink)",
  quiet: undefined,
  plain: undefined,
};
const toned = (tone: CopyTone) => ({
  className: tone === "quiet" ? "text-muted-foreground" : undefined,
  style: INK[tone] ? { color: INK[tone] } : undefined,
});

/** A result that reads differently after a check, for the announcement. */
const facts = (entries: readonly CapabilityEntry[]) =>
  new Map(
    entries.map((entry) => [entry.id, `${entry.availability}\0${entry.guarantee?.strength}`]),
  );

/**
 * Settings › This brain › System (#3139): what this server reports it can do
 * for this brain, how strongly each protection holds and how recent the
 * evidence is. It reads the one shared report and changes nothing: no switch
 * here grants trust, permission or a mode, and Check again only repeats the
 * server's own probes.
 *
 * It is the one place that lists resource limits. What is stored and how full
 * the disk is stay on Storage.
 */
export function SystemTab({ active }: { active: boolean }) {
  return active ? <SystemPane /> : null;
}

function SystemPane() {
  const root = useBrainUiRoot(),
    evidence = useCapabilityReport(),
    { report, answered, checking, failure, receivedAt, check } = evidence,
    now = useNow(30_000),
    id = useId();
  const entry = useUIStore((s) => s.systemEntry),
    target = useUIStore((s) => s.systemFocus);
  const pane = useRef<HTMLDivElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    checks = useRef<HTMLElement>(null),
    focused = useRef<Element | null>(null);
  const [said, setSaid] = useState("");
  const settled = answered || failure !== null;

  // Lands once the report says whether the asked-for row exists, after the
  // drawer's and the section list's own focus in the opening commit.
  useEffect(() => {
    if (!target || !settled) return;
    const frame = requestAnimationFrame(() => {
      const capability = target.startsWith("capability:") ? target.slice(11) : null;
      const node =
        target === "limits"
          ? pane.current?.querySelector<HTMLElement>("[data-system-limits]")
          : capability
            ? [...(pane.current?.querySelectorAll<HTMLElement>("[data-capability]") ?? [])].find(
                (row) => row.dataset.capability === capability,
              )
            : null;
      if (!focusFirst([node, heading.current], true)) return;
      if (capability && !node && report) setSaid("That item isn't in this brain's report.");
      root.stores.ui.setState({ systemFocus: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [root, target, settled, report]);

  // One announcement when a check ends, from the facts before and after it.
  // Emptied when it starts, so the same outcome is announced a second time.
  const [before, setBefore] = useState<Map<string, string> | null>(null);
  if (checking && !before) {
    setBefore(facts(report?.capabilities ?? []));
    setSaid("");
  } else if (!checking && before) {
    setBefore(null);
    if (failure) setSaid(failureLine(failure.reason, receivedAt));
    else if (report) {
      const next = facts(report.capabilities ?? []);
      const changed = [...new Set([...before.keys(), ...next.keys()])].filter(
        (key) => before.get(key) !== next.get(key as CapabilityEntry["id"]),
      ).length;
      setSaid(
        `Check finished. ${changed ? `${changed} ${changed === 1 ? "result" : "results"} changed.` : "No changes."}`,
      );
    }
  }

  // The words a check adds push its button down: both stay in view while it has focus.
  useLayoutEffect(() => {
    if (checks.current?.contains(document.activeElement))
      checks.current.scrollIntoView({ block: "nearest" });
  }, [checking, failure]);

  // The focused control can leave with what it stood beside, as when another
  // account clears the report or a first one arrives at last: go to the start.
  const shown = report !== null;
  useLayoutEffect(() => {
    if (focused.current?.isConnected === false && document.activeElement === document.body)
      focusFirst([heading.current], true);
  }, [shown]);

  const back = () => {
    const link =
      entry && !entry.tab && !entry.panel
        ? document.querySelector(`[${SYSTEM_LINK}="${CSS.escape(entry.key)}"]`)
        : true;
    // The link went away meanwhile, such as with its chat: stay in Settings, at its start.
    if (!link) root.stores.ui.getState().setSettingsTab("models");
    else root.stores.ui.getState().backFromSystem();
  };

  const old = failure !== null;
  const entries = Array.isArray(report?.capabilities) ? report.capabilities : [];
  const limits = Array.isArray(report?.limits) ? report.limits : [];
  const mode = report ? MODES[report.mode] : undefined;
  const table = (caption: string, rows: CapabilityEntry[]) => (
    <CapabilityTable caption={caption} rows={rows} now={now} old={old} mode={report?.mode} />
  );

  return (
    // `relative`: the hidden table headings are placed inside this scroller, never past it.
    <div
      ref={pane}
      className="relative min-h-0 flex-1 overflow-y-auto"
      data-system-pane=""
      onFocus={(event) => void (focused.current = event.target)}
      onBlur={() => void (focused.current = null)}
    >
      <span role="status" aria-live="polite" className="sr-only">
        {said}
      </span>
      <div
        className={cn(
          "grid w-full min-w-0 grid-cols-1 gap-6 p-3 text-sm @[560px]/settings-pane:p-5",
          WIDE_CONTENT,
        )}
        data-settings-content=""
        style={{ overflowWrap: "anywhere" }}
      >
        <header className="grid min-w-0 justify-items-start gap-2">
          {entry && (
            <Button
              label="Back"
              icon="back"
              tone="quiet"
              size="sm"
              block={false}
              reach
              onClick={back}
            />
          )}
          <h2 ref={heading} tabIndex={-1} className="text-xl font-semibold">
            System
          </h2>
          <Prose className="text-muted-foreground">
            What this server can do for this brain, and how it is protected.
          </Prose>
        </header>

        {!report ? (
          answered ? (
            <Callout tone="neutral" variant="boxed" icon="attention">
              <Prose as="span">
                This brain doesn't report its capabilities. Features may still work; their
                protections are unknown.
              </Prose>
            </Callout>
          ) : failure ? (
            <div role="alert" className="grid justify-items-start gap-2">
              <p>Couldn't read this brain's report: {failure.reason}.</p>
              <CheckButton
                label={checking ? "Checking…" : "Try again"}
                busy={checking}
                onClick={check}
              />
            </div>
          ) : (
            <Placeholder variant="loading" lines={4} />
          )
        ) : (
          <>
            <section
              aria-labelledby={`${id}-mode`}
              className="grid min-w-0 gap-2"
              data-system-mode={report.mode}
            >
              <h3 id={`${id}-mode`} className="font-semibold">
                Mode
              </h3>
              <Surface>
                <div className="grid min-w-0 gap-1">
                  <p className="font-semibold">{mode?.name ?? "Unknown"}</p>
                  {mode && <Prose>{mode.impact}</Prose>}
                  {report.modeReason && (
                    <Prose className="text-xs text-muted-foreground">{report.modeReason}</Prose>
                  )}
                </div>
              </Surface>
            </section>

            <section aria-labelledby={`${id}-do`} className="grid min-w-0 gap-2">
              <h3 id={`${id}-do`} className="font-semibold">
                What you can do
              </h3>
              {table(
                "What you can do",
                entries.filter((row) => row.group === "can_do"),
              )}
            </section>

            <section aria-labelledby={`${id}-protections`} className="grid min-w-0 gap-2">
              <h3 id={`${id}-protections`} className="font-semibold">
                Protections
              </h3>
              {table(
                "Protections",
                // A group this client does not know is listed here rather than dropped.
                entries.filter((row) => row.group !== "can_do" && row.group !== "limit"),
              )}
            </section>

            <section aria-labelledby={`${id}-limits`} className="grid min-w-0 gap-2">
              <h3 id={`${id}-limits`} tabIndex={-1} data-system-limits="" className="font-semibold">
                Resource limits
              </h3>
              {table(
                "Resource limits",
                entries.filter((row) => row.group === "limit"),
              )}
              {limits.length > 0 && <Limits limits={limits} now={now} old={old} />}
            </section>

            <section
              ref={checks}
              aria-label="Check again"
              className="grid min-w-0 justify-items-start gap-2"
            >
              {failure && receivedAt !== null && (
                <Callout tone="gold" variant="boxed" icon="attention">
                  <Prose as="span">{failureLine(failure.reason, receivedAt)}</Prose>
                </Callout>
              )}
              <CheckButton
                label={checking ? "Checking…" : failure ? "Try again" : "Check again"}
                busy={checking}
                onClick={check}
              />
              {checking && receivedAt !== null && (
                <p className="text-xs">
                  Showing results from {reportTime(receivedAt)} while checking.
                </p>
              )}
              <Prose className="text-xs text-muted-foreground">
                Checking only looks at this server. It doesn't change what is allowed.
              </Prose>
            </section>
          </>
        )}
      </div>
    </div>
  );
}

const failureLine = (reason: string, receivedAt: number | null) =>
  `Couldn't check: ${reason}.${receivedAt === null ? "" : ` Showing results from ${reportTime(receivedAt)}.`}`;

/** Keeps its focus while it runs: `aria-busy` and `aria-disabled`, never `disabled`. */
function CheckButton({
  label,
  busy,
  onClick,
}: {
  label: string;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <span aria-busy={busy} className="inline-flex" data-system-check="">
      <Button
        label={label}
        icon="retry"
        tone="quiet"
        size="md"
        block={false}
        reach
        ariaDisabled={busy}
        onClick={busy ? () => {} : onClick}
      />
    </span>
  );
}

/**
 * Four columns where the pane has room for them, stacked rows where it has
 * not. The breakpoint is in rem, so enlarged text stacks a wide pane too. The
 * roles are written out because `display: block` drops a table's own.
 */
const CELL =
  "block py-0.5 @[44rem]/settings-pane:table-cell @[44rem]/settings-pane:py-2.5 @[44rem]/settings-pane:pr-4 align-top";
const STACKED_LABEL = "text-muted-foreground @[44rem]/settings-pane:hidden";

function CapabilityTable({
  caption,
  rows,
  now,
  old,
  mode,
}: {
  caption: string;
  rows: CapabilityEntry[];
  now: number;
  old: boolean;
  mode: CapabilityReport["mode"] | undefined;
}) {
  if (!rows.length) return <p className="text-xs text-muted-foreground">Nothing reported.</p>;
  return (
    <table
      role="table"
      aria-label={caption}
      className="block w-full min-w-0 text-left text-xs @[44rem]/settings-pane:table @[44rem]/settings-pane:table-fixed"
    >
      <thead
        role="rowgroup"
        className="sr-only @[44rem]/settings-pane:not-sr-only @[44rem]/settings-pane:table-header-group"
      >
        <tr role="row" className="text-muted-foreground">
          {["Capability", "Availability", "Protection", "Evidence"].map((name, index) => (
            <th
              key={name}
              role="columnheader"
              scope="col"
              className={cn("py-1 pr-4 font-medium", index === 1 ? "w-[34%]" : "w-[22%]")}
            >
              {name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block @[44rem]/settings-pane:table-row-group">
        {rows.map((row) => {
          const availability = availabilityWord(row),
            strength = strengthWord(row.guarantee?.strength),
            seen = evidenceWord(row.evidence, now, old),
            { reason, remedy } = explanation(row);
          return (
            <tr
              key={row.id}
              role="row"
              data-capability-row={row.id}
              className="block border-t border-border py-2.5 @[44rem]/settings-pane:table-row @[44rem]/settings-pane:py-0"
            >
              <th
                role="rowheader"
                scope="row"
                className={cn(CELL, "text-[0.8125rem] font-semibold")}
              >
                <span tabIndex={-1} data-capability={row.id} className="inline-block rounded-sm">
                  {row.label ?? row.id}
                </span>
              </th>
              <td role="cell" className={CELL} data-fact="availability">
                <span className={STACKED_LABEL}>Availability: </span>
                <span {...toned(availability.tone)}>{availability.text}</span>
                {(reason || remedy) && (
                  <p className="mt-1">
                    <Remedy entry={row} mode={mode} />
                  </p>
                )}
                {row.remedy === "configure_profile" && <OpenAccounts />}
              </td>
              <td role="cell" className={CELL} data-fact="protection">
                <span className={STACKED_LABEL}>Protection: </span>
                <span {...toned(strength.tone)}>{strength.text}</span>
                {row.guarantee?.scope ? (
                  <span className="text-muted-foreground @[44rem]/settings-pane:block">
                    <span className="@[44rem]/settings-pane:hidden"> · </span>
                    {row.guarantee.scope}
                  </span>
                ) : null}
              </td>
              <td role="cell" className={CELL} data-fact="evidence">
                <span className={STACKED_LABEL}>Evidence: </span>
                <span {...toned(seen.tone)}>{seen.text}</span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function OpenAccounts() {
  const root = useBrainUiRoot();
  return (
    <div className="mt-2 flex">
      <Button
        label="Open Accounts"
        tone="quiet"
        size="sm"
        block={false}
        reach
        onClick={() => root.stores.ui.getState().setSettingsTab("accounts")}
      />
    </div>
  );
}

/** The effective values, each with who enforces it. Usage and capacity are Storage's. */
function Limits({ limits, now, old }: { limits: CapabilityLimit[]; now: number; old: boolean }) {
  return (
    <ul
      aria-label="Limit values"
      data-limit-values=""
      className="grid min-w-0 gap-x-6 gap-y-1 border-t border-border pt-2.5 text-xs @[44rem]/settings-pane:grid-cols-2"
    >
      {limits.map((limit) => {
        const seen = evidenceWord(
          { observedAt: limit.observedAt, source: "", freshness: "fresh" },
          now,
          old,
        );
        return (
          <li key={limit.id} data-limit={limit.id}>
            <span className="font-semibold">{limit.label ?? limit.id}</span>: {limitValue(limit)}
            <span className="text-muted-foreground">
              {" "}
              · {limit.value === null ? "not enforced" : strengthWord(limit.strength).text} ·{" "}
              {seen.text}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

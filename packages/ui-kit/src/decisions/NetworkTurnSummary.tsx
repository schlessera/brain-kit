import { useState, type ReactNode } from "react";

import { Disclosure } from "../blocks/Disclosure.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { TextButton } from "../primitives/TextButton.js";
import { accent, color, font } from "../var-tokens.js";

/** Allowed connections by what allowed them. Absent means none. */
export interface NetworkTurnAllowed {
  /** The grant for every site, for this chat. */
  session?: number;
  /** The grant for this one site. */
  origin?: number;
  /** One answer on a card. */
  once?: number;
  /** A standing rule the answer saved: "Always allow this host". */
  rule?: number;
  /** Allowed, and the host reported none of the above. */
  unscoped?: number;
}

export interface NetworkTurnSiteRow extends NetworkTurnAllowed {
  /** Drawn exactly as the host reported it. */
  host: string;
}

export interface NetworkTurnOutcome {
  outcome: "denied" | "expired" | "withdrawn" | "unknown";
  /** Absent when the host did not report which site it was for. */
  host?: string;
  count: number;
}

export interface NetworkTurnSummaryProps {
  /** In order of first contact. The kit never re-sorts them, so an open list does not move. */
  sites: readonly NetworkTurnSiteRow[];
  /** Allowed connections that belong to no entry of `sites`. */
  unreported?: NetworkTurnAllowed;
  /** `sites` stopped at its limit, so `unreported` also counts connections to sites it does not name. */
  sitesFull?: boolean;
  /** Everything that was not allowed. Spelled out on the closed line. */
  exceptions: readonly NetworkTurnOutcome[];
  /** `exceptions` stopped naming sites at its limit, so one without a host may be for a site it does not name. */
  outcomesFull?: boolean;
  /** The counts are a lower bound, and the line says so. */
  incomplete?: boolean;
  /** False for connections the host tied to no turn. */
  turnReported?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Rows a list shows before "Show all". */
const FIRST_ROWS = 6;

const SCOPES = ["session", "origin", "once", "rule", "unscoped"] as const;
const SCOPE_WORDS: Record<(typeof SCOPES)[number], string> = {
  session: "all-sites grant",
  origin: "site grant",
  once: "once",
  rule: "standing rule",
  unscoped: "no grant reported",
};
const OUTCOME_WORDS: Record<NetworkTurnOutcome["outcome"], string> = {
  denied: "Denied",
  expired: "Expired",
  withdrawn: "Withdrawn",
  unknown: "Unknown",
};
/** What stands in for a site: at a list's limit, the host may have reported one that the list does not name. */
const noSite = (full: boolean | undefined) =>
  full ? "Other sites, or not reported" : "Site not reported";

const total = (counts: NetworkTurnAllowed = {}) =>
  SCOPES.reduce((sum, scope) => sum + (counts[scope] ?? 0), 0);

/** "all-sites grant", or "site grant 5 · once 1" when more than one thing allowed the site. */
function allowedBy(counts: NetworkTurnAllowed): string {
  const used = SCOPES.filter((scope) => (counts[scope] ?? 0) > 0);
  if (used.length === 1) return SCOPE_WORDS[used[0]!];
  return used.map((scope) => `${SCOPE_WORDS[scope]} ${counts[scope]}`).join(" · ");
}

function outcomeIcon(exceptions: readonly NetworkTurnOutcome[]): IconName {
  const kinds = new Set(exceptions.map((entry) => entry.outcome));
  if (kinds.size === 0) return "policy";
  if (kinds.size > 1) return "failed";
  return kinds.has("denied") ? "deny" : kinds.has("withdrawn") ? "withdrawn" : "failed";
}

interface Line {
  label: ReactNode;
  /** Never truncated. */
  meta?: string;
  /** The wide wording and the outcomes, whatever the width draws. */
  name: string;
}

function lineOf(p: NetworkTurnSummaryProps): Line {
  const allowed = p.sites.reduce((sum, site) => sum + total(site), 0) + total(p.unreported);
  const refused = p.exceptions.reduce((sum, entry) => sum + entry.count, 0);
  const named = p.turnReported !== false;

  // One answer and nothing else: the line is that answer, outcome first.
  if (named && !p.incomplete && allowed + refused === 1) {
    const refusal = p.exceptions[0];
    const word = refusal
      ? OUTCOME_WORDS[refusal.outcome]
      : p.sites[0]?.once || p.unreported?.once
        ? "Allowed once"
        : undefined;
    if (word) {
      const host = (refusal ? refusal.host : p.sites[0]?.host) ?? noSite(false).toLowerCase();
      const text = `${word} · ${host}`;
      return {
        label: refusal ? <span style={{ color: accent.red.ink }}>{text}</span> : text,
        name: `${word}, ${host}`,
      };
    }
  }

  const prefix = named ? "Network" : "Network, turn not reported";
  const kinds = new Set(p.exceptions.map((entry) => entry.outcome));
  const meta =
    refused === 0
      ? undefined
      : kinds.size === 1
        ? `${refused} ${p.exceptions[0]!.outcome}`
        : `${refused} exceptions`;
  const siteCount = p.sites.length;
  const partial = total(p.unreported) > 0 || p.incomplete === true;
  const where =
    siteCount === 0
      ? undefined
      : partial
        ? `${siteCount} known ${siteCount === 1 ? "site" : "sites"}`
        : siteCount === 1
          ? p.sites[0]!.host
          : `${siteCount} sites`;
  const noun = allowed === 1 ? "connection" : "connections";
  const uncounted = p.incomplete === true && allowed === 0;
  const count = p.incomplete ? `at least ${allowed}` : String(allowed);
  // A narrow line has no room for all of it beside an outcome: the count is what stays.
  const narrowLead = !meta
    ? `${named ? "Network" : "Network, no turn"} · `
    : p.incomplete
      ? ""
      : `${named ? "Network" : "No turn"} · `;
  // Without a lead the narrow line starts here.
  const first = (words: string) =>
    narrowLead ? (
      words
    ) : (
      <>
        <span className="bk-network-turn-wide">{words}</span>
        <span className="bk-network-turn-narrow">{words[0]!.toUpperCase() + words.slice(1)}</span>
      </>
    );
  return {
    label: (
      <span className="bk-network-turn-words">
        <span className="bk-network-turn-lead">
          <span className="bk-network-turn-wide">{`${prefix} · `}</span>
          <span className="bk-network-turn-narrow">{narrowLead}</span>
        </span>
        <span data-network-turn-count="">
          {uncounted ? (
            first("count incomplete")
          ) : (
            <>
              {first(`${count} `)}
              <span className="bk-network-turn-wide">{`${noun} `}</span>
              {"allowed"}
            </>
          )}
        </span>
        {where ? (
          <span
            className={`bk-network-turn-where${meta || p.incomplete ? " bk-network-turn-wide" : ""}`}
          >{` · ${where}`}</span>
        ) : null}
      </span>
    ),
    meta,
    name: [
      prefix,
      uncounted ? "count incomplete" : `${count} ${noun} allowed`,
      ...(where ? [where] : []),
      ...(meta ? [meta] : []),
    ].join(", "),
  };
}

const rowText = { font: `500 11px/1.5 ${font.mono}`, color: color.inkMute } as const;

/** The first rows of a list, then "Show all N"; the whole list scrolls inside its own box. */
function CappedList(p: {
  name: string;
  noun: string;
  rows: ReactNode[];
  ruled?: boolean;
  "data-list": string;
}) {
  const [all, setAll] = useState(false);
  const capped = p.rows.length > FIRST_ROWS;
  const showAll = all && capped;
  return (
    <div
      className="bk-network-turn-list"
      data-network-turn-list={p["data-list"]}
      data-ruled={p.ruled ? "" : undefined}
    >
      <div
        // The scroll box has nothing focusable inside it, so it takes the tab stop itself.
        {...(showAll ? { role: "group", "aria-label": p.name, tabIndex: 0 } : {})}
        className={showAll ? "bk-network-turn-scroll" : undefined}
      >
        <ul aria-label={p.name}>{showAll ? p.rows : p.rows.slice(0, FIRST_ROWS)}</ul>
      </div>
      {capped ? (
        <TextButton
          label={
            showAll ? `Show first ${FIRST_ROWS} ${p.noun}` : `Show all ${p.rows.length} ${p.noun}`
          }
          tone="meta"
          expanded={showAll}
          onClick={() => setAll(!showAll)}
        />
      ) : null}
    </div>
  );
}

const siteRow = (key: string, host: string, counts: NetworkTurnAllowed) => (
  <li key={key} className="bk-network-turn-row" data-network-turn-site={key}>
    <span className="bk-network-turn-host" style={{ color: color.ink }}>
      {host}
    </span>
    <span className="bk-network-turn-by">{allowedBy(counts)}</span>
    <span className="bk-network-turn-count" style={{ color: color.ink }}>
      {total(counts)}
    </span>
  </li>
);

/**
 * What one turn did on the network, as one line (#6570).
 *
 * A standing grant can allow a hundred connections in a turn. This is the
 * record of all of them, at a height that does not depend on how many there
 * were. Only its digits change while a turn runs, so nothing around it moves.
 *
 * Everything that was not allowed is on the closed line, in words, in the slot
 * that never truncates (D57: an error or uncertainty is not hidden behind a
 * disclosure). "Allowed" is the host's decision, not a request that succeeded,
 * and the note says what the host cannot: which agent opened a connection.
 *
 * It is NOT a live region. A burst would announce every connection; the chat
 * announces a turn's network use itself, once.
 *
 * Presentational only: no stores, no timers. The caller owns `open`.
 */
export function NetworkTurnSummary(p: NetworkTurnSummaryProps) {
  const line = lineOf(p);
  const unreported = total(p.unreported);
  return (
    <div className="bk-network-turn" data-kit-network-turn="">
      <Disclosure
        icon={outcomeIcon(p.exceptions)}
        label={line.label}
        ariaLabel={line.name}
        meta={line.meta}
        metaTone="red"
        open={p.open}
        onOpenChange={p.onOpenChange}
      >
        <div style={rowText} className="bk-network-turn-body">
          {p.exceptions.length > 0 ? (
            <CappedList
              data-list="outcomes"
              name="Not allowed"
              noun="outcomes"
              rows={p.exceptions.map((entry) => (
                <li
                  key={`${entry.outcome} ${entry.host ?? ""}`}
                  className="bk-network-turn-row"
                  data-network-turn-outcome={entry.outcome}
                >
                  <span className="bk-network-turn-host" style={{ color: accent.red.ink }}>
                    <Icon icon={outcomeIcon([entry])} size={12} color={accent.red.ink} />
                    <span>{`${OUTCOME_WORDS[entry.outcome]} · ${entry.host ?? noSite(p.outcomesFull).toLowerCase()}`}</span>
                  </span>
                  {entry.count > 1 ? (
                    <span className="bk-network-turn-count" style={{ color: color.ink }}>
                      {entry.count}
                    </span>
                  ) : null}
                </li>
              ))}
            />
          ) : null}
          {p.sites.length > 0 ? (
            <CappedList
              data-list="sites"
              name="Allowed sites"
              noun="sites"
              ruled={p.exceptions.length > 0}
              rows={p.sites.map((site) => siteRow(site.host, site.host, site))}
            />
          ) : null}
          {unreported > 0 ? (
            <ul aria-label={noSite(p.sitesFull)}>
              {siteRow("", noSite(p.sitesFull), p.unreported!)}
            </ul>
          ) : null}
          {p.incomplete ? (
            <p data-network-turn-incomplete="">
              Brain did not keep all of these counts. There may be more than shown.
            </p>
          ) : null}
          <p data-network-turn-note="">
            May include subagents and commands. The host doesn't report which one opened a
            connection.
          </p>
        </div>
      </Disclosure>
    </div>
  );
}

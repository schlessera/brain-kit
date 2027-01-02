import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { Button } from "../primitives/Button.js";
import { OptionalActionButton } from "../internal/optional-action-button.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { Placeholder } from "../states/Placeholder.js";
import { accent, color, font, token } from "../var-tokens.js";
import type { Tone } from "../types.js";

/**
 * `DetailSection` — a part of an object loaded only when the reader asks,
 * from the service the object came from (#3800, design #3795 §7; shared by
 * the Gmail components under ruling G2 of #4209). The host owns the client
 * and passes the section's `state`; the kit draws it. `GitHubDetailSection`
 * is this section with `source="GitHub"`.
 *
 * | state           | shows |
 * |-----------------|-------|
 * | `idle`          | the load button; "Loads from {source} when you ask. Brain won't see it." |
 * | `loading`       | ghost rows; static under reduced motion |
 * | `loaded`        | the rows, "Load more" while `moreLabel` is set, and "Loaded for you · Brain hasn't read these" |
 * | `empty`         | "{source} returned no {noun} for this {object}." |
 * | `error`         | the failure and its status (or who answered, `failure`), and Try again unless a retry gets the same refusal |
 * | `rate-limited`  | when the limit resets, and Try again after that time (enabled) |
 * | `no-credential` | no access to the source is set up |
 * | `unavailable`   | the source can't be reached from this brain right now (Gmail's `unavailable`), or why, from `failure.reason` |
 * | `gone`          | the source no longer shows the object to this brain |
 * | `needs-grant`   | the source asked for approval and this chat holds no session grant to answer with: how to give one (`grantNote`), and Try again |
 * | `changed`       | the object at the source no longer starts with what Brain read (for a `slice`, no longer has it in the same place), so the rest can't be shown; no action |
 *
 * Display-only honesty: what loads here is for the reader. The section says
 * so, and the "Brain read" line on the object never changes.
 *
 * A classified `failure` (#4653, ruling Q5) says who answered a failed load,
 * and replaces the generic error sentence: the source ("Gmail answered
 * 503."), Brain's own server ("Brain's server answered 502.") or nobody ("No
 * answer from Brain's server."). A refusal that would answer a retry the same
 * way (`forbidden`, `invalid_input`) offers no Try again (Q4), and the host's
 * reason token is never printed (Q3). In `unavailable`, its `reason` says
 * why when the reason is one the section has words for (`not_connected`,
 * `restricted`, `revoked`); any other keeps the generic sentence. Retained
 * evidence asserts nothing about the account now: only this outcome drives
 * the words. A caller that passes no `failure` (GitHub's) draws exactly what
 * it did.
 *
 * Focus: Load more moves focus to the first new row once it arrives. A
 * failure, empty, unavailable, changed or needs-grant state is announced
 * politely, once, through one live region that changes only when the state
 * does.
 */
type DetailState =
  | "idle"
  | "loading"
  | "loaded"
  | "empty"
  | "error"
  | "rate-limited"
  | "no-credential"
  | "unavailable"
  | "gone"
  | "needs-grant"
  | "changed";

/**
 * Who answered a load that failed (#4653). `by` is `"gmail"` for the
 * source's own answer through the host, `"host"` for Brain's server's own
 * refusal or proxy answer, `"none"` for no answer at all. `status` is what
 * was answered: an HTTP status, or a refusal code (`forbidden`,
 * `invalid_input`). `reason` is the host's closed reason token; only
 * `unavailable` reads it, and no state prints it.
 */
interface DetailFailure {
  by: "gmail" | "host" | "none";
  status?: number | string;
  reason?: string | null;
}

interface DetailSectionProps {
  state: DetailState;
  /** Where the part loads from, as the reader knows it: "GitHub", "Gmail". */
  source: string;
  /** What loads: "commits", "comments", "the rest of this message". Also the group's name. */
  noun: string;
  /** The object it belongs to: "pull request", "issue", "message". */
  object: string;
  /** The idle button: "Show commits · 4 of 112 in result". */
  idleLabel: string;
  /** The loaded state's Load more: "Load 30 more · 32 of 112 shown". Absent once everything has loaded. */
  moreLabel?: string;
  /** `error`: what the source answered, e.g. 502. Absent when there was no answer. */
  errorStatus?: number | string;
  /** `error` and `unavailable`: who answered and how (#4653). Replaces `errorStatus` when set. */
  failure?: DetailFailure;
  /** How a sentence opens on what loads, where `noun` would read long: "The rest". Defaults to `noun`, capitalised. */
  lead?: string;
  /** Whose account reaches the source, for `unavailable`'s reasons: "Google" for Gmail. Defaults to `source`. */
  account?: string;
  /** `rate-limited`: the wall-clock time the limit resets ("14:32"), and how long until then ("12 min"). */
  resetAt?: string;
  resetIn?: string;
  /**
   * `needs-grant`: what the reader does so the source answers, in the words of
   * the source's own approval cards (#5542). The source asked for approval and
   * this chat holds no grant to answer it with, so nothing failed: the state
   * never says the source didn't answer.
   */
  grantNote?: string;
  /** How the loaded note names what loaded: "these" rows (the default) or "this" one text. */
  pronoun?: "these" | "this";
  /**
   * What Brain read is a slice that starts past the object's start (#6057): `changed` says the object no longer has
   * it in the same place, since it never began with it.
   */
  slice?: boolean;
  /** Its buttons reach 44px under a coarse pointer (`Button`'s `reach`). Off by default, as GitHub's are. */
  reach?: boolean;
  /** The attribute that carries the state on the section, for the host's tests: `data-github-detail`. */
  attribute?: `data-${string}`;
  /** The loaded rows. */
  children?: ReactNode;
  onLoad?: () => void;
  onLoadMore?: () => void;
  onRetry?: () => void;
}

/** Mono meta text under a control. */
const META: CSSProperties = {
  font: `400 10.5px/1.5 ${font.mono}`,
  color: color.inkMute,
};

function Notice({
  tone,
  icon,
  glyph,
  children,
}: {
  tone: Tone;
  icon?: IconName;
  glyph?: string;
  children: ReactNode;
}) {
  const toned = tone !== "neutral";
  const box: CSSProperties = {
    display: "flex",
    gap: 6,
    alignItems: "flex-start",
    padding: "9px 11px",
    borderRadius: 8,
    border: `1px solid ${toned ? token(`chip-border-${tone}`) : color.line}`,
    background: toned ? token(`chip-tint-${tone}`) : "transparent",
    font: `400 12px/1.5 ${font.body}`,
    color: color.ink,
  };
  return (
    <div style={box}>
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          paddingTop: 2,
          color: toned ? accent[tone].ink : color.inkMute,
        }}
      >
        {icon ? <Icon icon={icon} size={12} /> : glyph}
      </span>
      <span style={{ minWidth: 0 }}>{children}</span>
    </div>
  );
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Refusals a retry would get again: no Try again (ruling Q4). */
const FINAL = new Set<number | string>(["forbidden", "invalid_input"]);

/** The sentence after "Couldn't load …." that says who answered, and what. */
function answered(failure: DetailFailure, source: string): string {
  if (failure.by === "none") return "No answer from Brain's server.";
  const who = failure.by === "gmail" ? source : "Brain's server";
  if (failure.status === "forbidden")
    return failure.by === "gmail"
      ? `${source} refused access to it.`
      : "Brain's server didn't allow it for this login.";
  if (failure.status === "invalid_input") return `${who} refused the request.`;
  if (failure.status === undefined) return `${who} answered with an error.`;
  return `${who} answered ${failure.status}.`;
}

export function DetailSection(p: DetailSectionProps) {
  const rows = useRef<HTMLDivElement>(null);
  const pending = useRef<number | null>(null);
  const source = p.source;

  useLayoutEffect(() => {
    const el = rows.current;
    if (pending.current === null || !el || p.state !== "loaded") return;
    const first = el.children[pending.current] as HTMLElement | undefined;
    if (!first) return;
    pending.current = null;
    if (!first.matches("a[href],button,input,select,textarea,[tabindex]")) first.tabIndex = -1;
    first.focus();
  }, [p.children, p.state]);

  const loadMore = () => {
    pending.current = rows.current?.children.length ?? null;
    p.onLoadMore?.();
  };

  const grantNote =
    p.grantNote ?? `${capitalise(p.noun)} shows once this chat holds a session grant for it.`;
  const lead = p.lead ?? capitalise(p.noun);
  const account = p.account ?? source;
  const failure = p.failure;
  // A classified failure says who answered; without one, the section says what it always has.
  const failed = failure ? `Couldn't load ${p.noun}. ${answered(failure, source)}` : null;
  const retry = !failure || failure.status === undefined || !FINAL.has(failure.status);
  // Only the reason the outcome carried decides the words; nothing is assumed about the account now.
  const reason = failure?.reason ?? null;
  const unreachable =
    reason === "not_connected"
      ? `${lead} can't load: no ${account} account is connected to this brain now. What Brain read is still shown above.`
      : reason === "restricted" || reason === "revoked"
        ? `${lead} can't load: ${account} access for this brain was revoked. What Brain read is still shown above.`
        : null;
  const changed = `${lead} can't be shown: this ${p.object} in ${source} ${p.slice ? "no longer has what Brain read in the same place" : "no longer starts with what Brain read"}. What Brain read is still shown above.`;
  const announcement =
    p.state === "error"
      ? (failed ??
        `Couldn't load ${p.noun}.${p.errorStatus !== undefined ? ` ${source} answered ${p.errorStatus}.` : ""}`)
      : p.state === "rate-limited"
        ? `${source}'s request limit is used up.${p.resetAt ? ` It resets at ${p.resetAt}.` : ""}`
        : p.state === "empty"
          ? `${source} returned no ${p.noun} for this ${p.object}.`
          : p.state === "no-credential"
            ? `Details can't load: this brain has no ${source} access set up.`
            : p.state === "unavailable"
              ? (unreachable ??
                `${capitalise(p.noun)} can't load: ${source} isn't available to this brain right now.`)
              : p.state === "gone"
                ? `${source} no longer shows this ${p.object} to this brain.`
                : p.state === "needs-grant"
                  ? grantNote
                  : p.state === "changed"
                    ? changed
                    : "";

  const hasRows = p.children !== undefined && p.children !== null && p.children !== false;
  const showRows =
    hasRows &&
    (p.state === "loaded" ||
      p.state === "loading" ||
      p.state === "error" ||
      p.state === "rate-limited" ||
      p.state === "needs-grant");
  const marker = { [p.attribute ?? "data-detail"]: p.state };

  return (
    <div
      role="group"
      style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
      aria-label={p.noun}
      aria-busy={p.state === "loading" || undefined}
      {...marker}
    >
      <div role="status" className="bk-sr-only">
        {announcement}
      </div>

      {p.state === "idle" ? (
        <>
          <OptionalActionButton
            label={p.idleLabel}
            tone="ghost"
            size="md"
            reach={p.reach}
            onClick={p.onLoad}
          />
          <div style={META}>{`Loads from ${source} when you ask. Brain won't see it.`}</div>
        </>
      ) : null}

      {showRows ? (
        <div ref={rows} style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
          {p.children}
        </div>
      ) : null}

      {p.state === "loading" ? (
        <Placeholder
          variant="loading"
          lines={3}
          bordered={false}
          seed={`${source.toLowerCase()}-${p.noun}`}
          message={`Loading ${p.noun} from ${source}…`}
          pad={0}
        />
      ) : null}

      {p.state === "loaded" ? (
        <>
          {p.moreLabel ? (
            <Button label={p.moreLabel} tone="ghost" size="md" reach={p.reach} onClick={loadMore} />
          ) : null}
          <div style={META}>{`Loaded for you · Brain hasn't read ${p.pronoun ?? "these"}`}</div>
        </>
      ) : null}

      {p.state === "empty" ? (
        <Notice tone="neutral" glyph="—">
          {`${source} returned no `}
          {p.noun} for this {p.object}.
        </Notice>
      ) : null}

      {p.state === "error" ? (
        <>
          <Notice tone="red" icon="deny">
            {failed ?? (
              <>
                Couldn't load {p.noun}.
                {p.errorStatus !== undefined
                  ? ` ${source} answered ${p.errorStatus}.`
                  : ` ${source} didn't answer.`}
              </>
            )}
          </Notice>
          {retry ? (
            <OptionalActionButton
              label="Try again"
              tone="ghost"
              size="md"
              reach={p.reach}
              onClick={p.onRetry}
            />
          ) : null}
        </>
      ) : null}

      {p.state === "rate-limited" ? (
        <>
          <Notice tone="gold" icon="later">
            {`${source}'s request limit is used up.`}
            {p.resetAt ? ` It resets at ${p.resetAt}${p.resetIn ? ` (in ${p.resetIn})` : ""}.` : ""}
          </Notice>
          {/* Enabled on purpose: a press before the reset shows the same notice. */}
          <OptionalActionButton
            label={p.resetAt ? `Try again after ${p.resetAt}` : "Try again later"}
            tone="ghost"
            size="md"
            reach={p.reach}
            onClick={p.onRetry}
          />
        </>
      ) : null}

      {p.state === "no-credential" ? (
        <Notice tone="neutral" icon="not-planned">
          {`Details can't load: this brain has no ${source} access set up. What the tool returned is still shown above.`}
        </Notice>
      ) : null}

      {p.state === "unavailable" ? (
        <Notice tone="neutral" icon="not-planned">
          {unreachable ??
            `${capitalise(p.noun)} can't load: ${source} isn't available to this brain right now. What the tool returned is still shown above.`}
        </Notice>
      ) : null}

      {p.state === "changed" ? (
        <Notice tone="neutral" icon="revert">
          {changed}
        </Notice>
      ) : null}

      {p.state === "gone" ? (
        <Notice tone="neutral" icon="not-planned">
          {`${source} no longer shows this `}
          {p.object} to this brain (removed, or access changed).
        </Notice>
      ) : null}

      {p.state === "needs-grant" ? (
        <>
          {/* Amber with the approval glyph, as the read card that gives the grant is: a question waiting, not a failure. */}
          <Notice tone="amber" icon="approval">
            {grantNote}
          </Notice>
          <OptionalActionButton
            label="Try again"
            tone="ghost"
            size="md"
            reach={p.reach}
            onClick={p.onRetry}
          />
        </>
      ) : null}
    </div>
  );
}

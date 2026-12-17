import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Button } from "../primitives/Button.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { TextButton } from "../primitives/TextButton.js";
import { Toggle } from "../primitives/Toggle.js";
import { UntrustedText } from "../evidence/UntrustedText.js";
import { accent, color, font, token } from "../var-tokens.js";
import { Mark, type PolicyMarkKind } from "./ChatPolicyOverview.js";

/**
 * The chat policy panel's inner views (#5982, epic #5914): the host detail a
 * row opens, the rule screen its "Always allow…" opens, and the strip with
 * Back that heads either. Presentational: the consumer owns which view is
 * open (`ChatPolicyPanel`'s `view`), every label and every action.
 */

const mono = (size: number, weight = 500) => `${weight} ${size}px/1.4 ${font.mono}`;

const caps = {
  margin: 0,
  font: mono(10),
  letterSpacing: "0.08em",
  textTransform: "uppercase" as const,
  color: color.inkMute,
};

export interface PolicyInnerViewProps {
  /** Where Back returns to, in words: "Inputs", or the host a rule is for. */
  backLabel: string;
  onBack: () => void;
  /** The view's state in words, right of Back: "4 to review", "Arriving". */
  status?: string;
  /** The status words' tone. A status also tints the strip. */
  statusTone?: "amber" | "teal" | "muted";
  children?: ReactNode;
}

/**
 * One inner view: a strip with Back and the view's state in words, then the
 * view. `ChatPolicyPanel` draws it in place of the overview and moves focus
 * to Back; Back is the consumer's `onBack`.
 */
export function PolicyInnerView(p: PolicyInnerViewProps) {
  const tone = p.statusTone ?? "amber";
  return (
    <section data-policy-view="" data-policy-part="">
      <div
        data-policy-view-strip=""
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          columnGap: 8,
          padding: "6px 14px 6px 4px",
          borderRadius: "10px 10px 0 0",
          background: p.status ? token("surface-tint-amber") : "transparent",
          borderBottom: `1px solid ${color.edge}`,
        }}
      >
        <button type="button" className="bk-policy-back" data-policy-back="" onClick={p.onBack}>
          <span aria-hidden="true" style={{ display: "inline-flex", color: color.inkDim }}>
            <Icon icon="back" size={14} />
          </span>
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <span className="bk-sr-only">Back to </span>
            {p.backLabel}
          </span>
        </button>
        {p.status ? (
          <p
            data-policy-view-status={tone}
            style={{
              ...caps,
              marginLeft: "auto",
              textAlign: "end",
              color:
                tone === "teal"
                  ? accent.teal.ink
                  : tone === "muted"
                    ? color.inkMute
                    : accent.amber.ink,
            }}
          >
            {p.status}
          </p>
        ) : null}
      </div>
      <div style={{ display: "grid", gap: 12, padding: "12px 16px 16px" }}>{p.children}</div>
    </section>
  );
}

/** An occurrence's state: what its glyph means. */
export type PolicyOccurrenceState =
  | "review"
  | "arriving"
  | "blocked"
  | "accepted"
  | "accepting"
  | "unknown";

/** Each occurrence state in words, read with the row: the glyph is never the only cue. */
const OCCURRENCE_WORDS: Record<PolicyOccurrenceState, string> = {
  review: "To review",
  arriving: "Arriving",
  blocked: "Blocked",
  accepted: "Accepted",
  accepting: "Accepting",
  unknown: "Result unknown",
};

const OCCURRENCE_MARK: Record<PolicyOccurrenceState, PolicyMarkKind> = {
  review: "review",
  arriving: "arriving",
  blocked: "blocked",
  accepted: "cleared",
  accepting: "accepting",
  unknown: "unknown",
};

export interface PolicyOccurrence {
  id: string;
  state: PolicyOccurrenceState;
  /** When, in words: "Today 08:27". Drawn in mono. */
  time: string;
  /** One line under the time: "http · :80", "web fetch", "not confirmed". */
  meta?: string;
  /**
   * The step that brought it in, from the transcript: the tool's name, and its
   * main argument as the call sent it ("Grep", "brain_* in knowledge/"). The
   * argument may carry words the chat read from a stranger, so it is drawn as
   * untrusted text, verbatim as code.
   */
  step?: { tool: string; argument?: string };
  /** How many times it repeated: drawn as "×18". */
  repeat?: number;
  /** Shows the step in the chat. */
  onShow?: () => void;
  /** Accepts this input on its own, beside Show. */
  accept?: { onPress: () => void; ariaLabel?: string; disabled?: boolean };
  /** Opened from a step mark. */
  highlighted?: boolean;
}

export interface PolicyDetailAction {
  label: string;
  onPress: () => void;
  /** fill: the teal primary. rule: a teal outline. plain: a neutral outline. */
  look?: "fill" | "rule" | "plain";
  disabled?: boolean;
  icon?: IconName;
  ariaLabel?: string;
}

export interface PolicyDetailReason {
  /** Picks the glyph; the text carries the words. */
  kind: "blocked" | "arriving" | "unknown" | "unavailable";
  text: string;
}

export interface PolicyHostDetailProps {
  /** The input's source, as a tag: "Network", "Web fetch", "Workspace read". */
  source: string;
  /** The group: a host, or a single input's source label. Drawn in mono. */
  label: string;
  /** One sentence saying what the group is. */
  summary: string;
  /** Facts drawn only when given, each a short label and its text. */
  facts?: { label: string; text: string }[];
  /** A count beside "Seen" when the list is folded: "Seen · 26". */
  seenCount?: number;
  occurrences: PolicyOccurrence[];
  /** Why the actions are what they are, above them. */
  reason?: PolicyDetailReason;
  primary?: PolicyDetailAction;
  secondary?: PolicyDetailAction;
  /** The highlighted occurrence's row, for a consumer that moves focus to it. */
  highlightRef?: Ref<HTMLLIElement>;
}

const REASON_MARK: Record<PolicyDetailReason["kind"], PolicyMarkKind> = {
  blocked: "blocked",
  arriving: "arriving",
  unknown: "unknown",
  unavailable: "blocked",
};

function Note(p: {
  id?: string;
  mark?: PolicyMarkKind;
  icon?: IconName;
  tone?: "gold" | "amber" | "plain";
  children: ReactNode;
  data: string;
}) {
  const border =
    p.tone === "gold"
      ? accent.gold.ink
      : p.tone === "amber"
        ? token("surface-border-amber")
        : color.edge;
  return (
    <p
      id={p.id}
      {...{ [`data-${p.data}`]: "" }}
      style={{
        display: "grid",
        gridTemplateColumns: "16px minmax(0, 1fr)",
        columnGap: 8,
        alignItems: "start",
        margin: 0,
        padding: "8px 10px",
        borderRadius: 8,
        border: `1px solid ${border}`,
        background: p.tone === "plain" ? token("surface-tint-neutral") : "transparent",
        font: `400 12px/1.5 ${font.body}`,
        color: color.ink,
        overflowWrap: "anywhere",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          justifyContent: "center",
          marginTop: 2,
          color: p.tone === "gold" ? accent.gold.ink : accent.amber.ink,
        }}
      >
        {p.icon ? <Icon icon={p.icon} size={13} /> : <Mark kind={p.mark ?? "unknown"} size={13} />}
      </span>
      <span>{p.children}</span>
    </p>
  );
}

function actionButton(a: PolicyDetailAction, describedBy: string | undefined, primary: boolean) {
  const look = a.look ?? (primary ? "fill" : "plain");
  return (
    <Button
      key={a.label}
      label={a.label}
      tone={look === "fill" ? "affirm" : "ghost"}
      icon={a.icon}
      center
      reach
      disabled={a.disabled}
      ariaLabel={a.ariaLabel}
      ariaDescribedBy={a.disabled ? describedBy : undefined}
      onClick={a.onPress}
      style={{
        flex: "1 1 0",
        width: "auto",
        minWidth: 0,
        ...(look === "rule"
          ? { color: accent.teal.ink, border: `1px solid ${token("surface-border-teal")}` }
          : look === "plain"
            ? { color: color.ink }
            : null),
      }}
    />
  );
}

/**
 * A code span that holds `text` verbatim: its fence is longer than any
 * backtick run in it. A line that opens with three or more backticks is a
 * block fence, so such a span opens after a no-break space.
 */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence.length >= 3 ? "\u00a0" : ""}${fence}${pad}${text}${pad}${fence}`;
}

/** An occurrence's step: the tool, then its argument as untrusted text on one line. */
function OccurrenceStep(p: { tool: string; argument?: string }) {
  // One line, cut before it is fenced: a newline would start a new block, and
  // a cut fence would let the rest read as markup.
  const line = Array.from(p.argument?.replace(/\s+/g, " ").trim() ?? "");
  const argument = line.length > 200 ? `${line.slice(0, 200).join("")}…` : line.join("");
  return (
    <div
      data-occurrence-step=""
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "baseline",
        columnGap: 6,
        minWidth: 0,
        font: `400 11px/1.4 ${font.body}`,
        color: color.inkDim,
      }}
    >
      <span data-occurrence-tool="" style={{ font: mono(11), color: color.inkDim }}>
        {p.tool}
      </span>
      {argument ? (
        <span style={{ display: "block", minWidth: 0, flex: "1 1 10em" }}>
          <UntrustedText text={codeSpan(argument)} source="this chat" frame="none" />
        </span>
      ) : null}
    </div>
  );
}

/**
 * A host's detail: its source, label and what it is, facts only when given,
 * the occurrences seen, a reason when the actions need one, and up to two
 * actions whose labels, presence and disabled state the consumer sets.
 */
export function PolicyHostDetail(p: PolicyHostDetailProps) {
  const reasonId = useId();
  const acceptColumn = p.occurrences.some((o) => o.accept);
  const actions = [p.primary, p.secondary].filter((a): a is PolicyDetailAction => Boolean(a));
  return (
    <div data-policy-detail="" style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <div style={{ display: "grid", gap: 6, justifyItems: "start" }}>
        <span
          data-policy-source=""
          style={{
            ...caps,
            font: mono(9.5),
            padding: "1px 5px",
            borderRadius: 4,
            border: `1px solid ${color.edge}`,
            color: color.inkDim,
          }}
        >
          {p.source}
        </span>
        <h2
          data-policy-detail-label=""
          style={{
            margin: 0,
            font: mono(17, 600),
            color: color.ink,
            overflowWrap: "anywhere",
          }}
        >
          {p.label}
        </h2>
        <p
          style={{
            margin: 0,
            font: `400 12.5px/1.5 ${font.body}`,
            color: color.inkDim,
            overflowWrap: "anywhere",
          }}
        >
          {p.summary}
        </p>
      </div>
      {p.facts?.length ? (
        <dl
          data-policy-facts=""
          style={{
            display: "grid",
            gridTemplateColumns: "64px minmax(0, 1fr)",
            columnGap: 10,
            rowGap: 6,
            margin: 0,
          }}
        >
          {p.facts.map((f) => (
            <div key={f.label} style={{ display: "contents" }}>
              <dt style={{ ...caps, paddingTop: 2 }}>{f.label}</dt>
              <dd
                style={{
                  margin: 0,
                  font: `400 12px/1.5 ${font.body}`,
                  color: color.ink,
                  overflowWrap: "anywhere",
                }}
              >
                {f.text}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      <section data-policy-seen="" style={{ display: "grid", gap: 4 }}>
        <h3 style={caps}>
          Seen
          {p.seenCount !== undefined ? <span>{` · ${p.seenCount}`}</span> : null}
        </h3>
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid" }}>
          {p.occurrences.map((o) => (
            <li
              key={o.id}
              ref={o.highlighted ? p.highlightRef : undefined}
              tabIndex={o.highlighted ? -1 : undefined}
              data-occurrence={o.state}
              data-highlighted={o.highlighted ? "" : undefined}
              className="bk-policy-occurrence"
            >
              <Mark kind={OCCURRENCE_MARK[o.state]} />
              <div style={{ minWidth: 0 }}>
                <span className="bk-sr-only">{OCCURRENCE_WORDS[o.state]}: </span>
                <span
                  data-occurrence-time=""
                  style={{
                    display: "block",
                    font: mono(12.5, 600),
                    color: color.ink,
                    overflowWrap: "anywhere",
                  }}
                >
                  {o.time}
                </span>
                {o.meta ? (
                  <span
                    data-occurrence-meta=""
                    style={{
                      display: "block",
                      font: `400 11px/1.4 ${font.body}`,
                      color: color.inkMute,
                      overflowWrap: "anywhere",
                    }}
                  >
                    {o.meta}
                  </span>
                ) : null}
                {o.step ? <OccurrenceStep {...o.step} /> : null}
              </div>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {o.repeat !== undefined ? (
                  <span data-occurrence-repeat="" style={{ font: mono(11), color: color.inkMute }}>
                    <span aria-hidden="true">×{o.repeat}</span>
                    <span className="bk-sr-only">{`${o.repeat} times`}</span>
                  </span>
                ) : null}
                {o.onShow ? (
                  <TextButton
                    label="Show"
                    tone="meta"
                    iconEnd="next"
                    ariaLabel={`Show ${o.time} in chat`}
                    onClick={o.onShow}
                  />
                ) : null}
                {o.accept && o.state !== "accepting" ? (
                  <TextButton
                    label="Accept"
                    data-occurrence-accept=""
                    ariaLabel={o.accept.ariaLabel ?? `Accept ${o.time}`}
                    disabled={o.accept.disabled}
                    onClick={o.accept.onPress}
                  />
                ) : acceptColumn ? (
                  <span aria-hidden="true" style={{ display: "grid", placeItems: "center" }}>
                    {/* Reserve the button's natural size at the current font and zoom. */}
                    <span
                      className="bk-text-btn"
                      style={{ gridArea: "1 / 1", visibility: "hidden" }}
                    >
                      Accept
                    </span>
                    {o.state === "accepting" ? (
                      <span className="bk-action-spinner" style={{ gridArea: "1 / 1" }}>
                        <Icon icon="loading" size={14} />
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      </section>
      {p.reason ? (
        <Note
          id={reasonId}
          data="policy-detail-reason"
          mark={REASON_MARK[p.reason.kind]}
          tone="plain"
        >
          {p.reason.text}
        </Note>
      ) : null}
      {actions.length ? (
        <div
          data-policy-detail-actions=""
          style={{
            display: "flex",
            gap: 10,
            paddingTop: 12,
            borderTop: `1px solid ${color.edge}`,
          }}
        >
          {actions.map((a, i) => actionButton(a, p.reason ? reasonId : undefined, i === 0))}
        </div>
      ) : null}
    </div>
  );
}

/** A scope's tag, in words. */
const SCOPE_TAGS = {
  broad: "Broad",
  recommended: "Recommended",
  "not-yet": "Not yet",
} as const;

export interface PolicyScopeOption {
  value: string;
  /** The scope itself, in mono: "*.ithaca.example", "harbor.ithaca.example". */
  label: string;
  /** What it covers: "every host under ithaca.example", "this host, any port". */
  sublabel: string;
  tag?: keyof typeof SCOPE_TAGS;
  /** Why it cannot be chosen. Given, the option is disabled and this replaces the sublabel. */
  disabled?: string;
}

export interface PolicyRuleSwitch {
  label: string;
  description: string;
  on: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}

export interface PolicyRuleEffect {
  /** A tick for what the rule will do, a dash for what it will not. */
  will: boolean;
  /** The line, in words that read on their own: "Not lift this chat's restriction". */
  text: string;
}

export interface PolicyRuleScreenProps {
  /** Default "Always allow…". */
  title?: string;
  /** Broadest first: each scope's box holds the next one's. */
  scopes: PolicyScopeOption[];
  value: string | null;
  onScope: (value: string) => void;
  /** Up to two switches, each with its description. */
  switches?: PolicyRuleSwitch[];
  /** The "This will" lines. */
  effects: PolicyRuleEffect[];
  /** A gold line for a broad scope or sending turned on. */
  warning?: string;
  /** The rule's last save could not be confirmed. */
  notConfirmed?: string;
  /** "Save rule", "Save rule for *.ithaca.example", "Saving rule…". */
  save: { label: string; onPress: () => void; disabled?: boolean };
}

/** One switch row: the label names the switch, the line under it describes it. */
function RuleSwitch(p: PolicyRuleSwitch) {
  const id = useId();
  const row = useRef<HTMLDivElement>(null);
  // `Toggle` names its switch from `labelledBy` and has no description prop;
  // the description is wired onto its switch here, unchanged otherwise.
  useEffect(() => {
    row.current
      ?.querySelector("[role='switch']")
      ?.setAttribute("aria-describedby", `${id}-description`);
  });
  return (
    <div
      ref={row}
      data-policy-switch=""
      className="bk-policy-switch"
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr) auto",
        columnGap: 12,
        alignItems: "center",
      }}
    >
      <span style={{ display: "grid", minWidth: 0 }}>
        <span
          id={`${id}-label`}
          style={{
            font: `500 12.5px/1.4 ${font.body}`,
            color: color.ink,
            overflowWrap: "anywhere",
          }}
        >
          {p.label}
        </span>
        <span
          id={`${id}-description`}
          style={{
            font: `400 11px/1.4 ${font.body}`,
            color: color.inkMute,
            overflowWrap: "anywhere",
          }}
        >
          {p.description}
        </span>
      </span>
      <Toggle
        on={p.on}
        tone="teal"
        labelledBy={`${id}-label`}
        disabled={p.disabled}
        onClick={() => p.onChange(!p.on)}
      />
    </div>
  );
}

/**
 * The rule screen: the scopes as nested boxes in one radio group (the
 * broadest box holds the narrower ones), up to two switches, the "This will"
 * lines, an optional warning and not-confirmed line, and Save.
 */
export function PolicyRuleScreen(p: PolicyRuleScreenProps) {
  const id = useId();
  const options = useRef<(HTMLDivElement | null)[]>([]);
  const enabled = p.scopes.flatMap((s, i) => (s.disabled ? [] : [i]));
  const selected = p.scopes.findIndex((s) => s.value === p.value && !s.disabled);
  const tabStop = selected >= 0 ? selected : (enabled[0] ?? -1);

  const choose = (i: number) => {
    const scope = p.scopes[i];
    if (!scope || scope.disabled) return;
    p.onScope(scope.value);
    options.current[i]?.focus();
  };
  // One radio group: the arrow keys move and select, and skip a disabled scope.
  const keys = (event: KeyboardEvent<HTMLDivElement>, i: number) => {
    const at = enabled.indexOf(i);
    const last = enabled.length - 1;
    let next: number | undefined;
    if (event.key === "ArrowDown" || event.key === "ArrowRight")
      next = enabled[at < 0 || at === last ? 0 : at + 1];
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft")
      next = enabled[at <= 0 ? last : at - 1];
    else if (event.key === "Home") next = enabled[0];
    else if (event.key === "End") next = enabled[last];
    else if (event.key === " " || event.key === "Enter") next = i;
    if (next === undefined) return;
    event.preventDefault();
    choose(next);
  };

  const box = (i: number): ReactNode => {
    const scope = p.scopes[i];
    if (!scope) return null;
    const on = i === selected;
    const optionId = `${id}-scope-${i}`;
    return (
      <div
        data-scope-box={scope.value}
        data-selected={on ? "" : undefined}
        data-disabled={scope.disabled ? "" : undefined}
        className="bk-policy-scope"
      >
        <div
          ref={(node) => {
            options.current[i] = node;
          }}
          role="radio"
          aria-checked={on}
          aria-disabled={scope.disabled ? true : undefined}
          aria-labelledby={`${optionId}-label`}
          aria-describedby={`${optionId}-sub${scope.tag ? ` ${optionId}-tag` : ""}`}
          tabIndex={i === tabStop ? 0 : -1}
          data-scope={scope.value}
          className="bk-policy-scope-option"
          onClick={() => choose(i)}
          onKeyDown={(event) => keys(event, i)}
        >
          <span aria-hidden="true" className="bk-policy-scope-dot" />
          <span style={{ display: "grid", minWidth: 0 }}>
            <span
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                columnGap: 8,
                rowGap: 2,
              }}
            >
              <span
                id={`${optionId}-label`}
                style={{
                  minWidth: 0,
                  font: mono(12.5, 600),
                  color: color.ink,
                  overflowWrap: "anywhere",
                }}
              >
                {scope.label}
              </span>
              {scope.tag ? (
                <span
                  id={`${optionId}-tag`}
                  data-scope-tag={scope.tag}
                  style={{
                    ...caps,
                    font: mono(9),
                    padding: "1px 5px",
                    borderRadius: 4,
                    border: `1px solid ${
                      scope.tag === "broad"
                        ? accent.gold.ink
                        : scope.tag === "recommended"
                          ? accent.teal.ink
                          : color.edge
                    }`,
                    color:
                      scope.tag === "broad"
                        ? accent.gold.ink
                        : scope.tag === "recommended"
                          ? accent.teal.ink
                          : color.inkMute,
                  }}
                >
                  {SCOPE_TAGS[scope.tag]}
                </span>
              ) : null}
            </span>
            <span
              id={`${optionId}-sub`}
              data-scope-sub=""
              style={{
                font: `400 11px/1.4 ${font.body}`,
                color: color.inkMute,
                overflowWrap: "anywhere",
              }}
            >
              {scope.disabled ?? scope.sublabel}
            </span>
          </span>
        </div>
        {box(i + 1)}
      </div>
    );
  };

  return (
    <div data-policy-rule="" style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <h2
        id={`${id}-title`}
        style={{ margin: 0, font: `600 15px/1.4 ${font.body}`, color: color.ink }}
      >
        {p.title ?? "Always allow…"}
      </h2>
      <div role="radiogroup" aria-labelledby={`${id}-title`} data-policy-scopes="">
        {box(0)}
      </div>
      {p.switches?.length ? (
        <div style={{ display: "grid", gap: 12 }}>
          {p.switches.slice(0, 2).map((s) => (
            <RuleSwitch key={s.label} {...s} />
          ))}
        </div>
      ) : null}
      <section
        data-policy-effects=""
        style={{ padding: "10px 12px", borderRadius: 8, background: token("surface-tint-neutral") }}
      >
        <h3 id={`${id}-effects`} style={{ ...caps, marginBottom: 6 }}>
          This will
        </h3>
        <ul
          aria-labelledby={`${id}-effects`}
          style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 5 }}
        >
          {p.effects.map((e) => (
            <li
              key={e.text}
              data-will={e.will ? "will" : "will-not"}
              style={{
                display: "grid",
                gridTemplateColumns: "14px minmax(0, 1fr)",
                columnGap: 8,
                font: `400 12px/1.45 ${font.body}`,
                color: e.will ? color.ink : color.inkDim,
                overflowWrap: "anywhere",
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  display: "inline-flex",
                  justifyContent: "center",
                  marginTop: 2,
                  color: e.will ? accent.teal.ink : color.inkMute,
                }}
              >
                {e.will ? <Icon icon="confirm" size={12} /> : "–"}
              </span>
              <span>{e.text}</span>
            </li>
          ))}
        </ul>
      </section>
      {p.warning ? (
        <Note data="policy-rule-warning" icon="attention" tone="gold">
          {p.warning}
        </Note>
      ) : null}
      {p.notConfirmed ? (
        <Note data="policy-rule-unconfirmed" mark="unknown" tone="amber">
          {p.notConfirmed}
        </Note>
      ) : null}
      <Button
        label={p.save.label}
        tone="affirm"
        center
        reach
        disabled={p.save.disabled}
        onClick={p.save.onPress}
      />
    </div>
  );
}

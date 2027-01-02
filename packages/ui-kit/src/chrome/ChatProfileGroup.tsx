import { useId } from "react";
import type { CSSProperties } from "react";
import { Disclosure } from "../blocks/Disclosure.js";
import { accent, color, font } from "../var-tokens.js";

/** Host-confirmed facts for one chat. Selection changes the next turn only. */
export interface ChatProfileFacts {
  profile: "governed" | "strict" | null;
  disabledReason?: string;
  saving?: boolean;
  error?: string;
  running?: boolean;
  /** Already resolved by the enforcing host; absent facts remain unknown. */
  limits: readonly { name: string; value: string; onHit?: string }[] | null;
  onProfile?: (profile: "governed" | "strict") => void;
  /** Whether this chat may change repositories (#4296). Omitted, the group is not drawn. */
  code?: ChatCodeFacts;
}

/** Repositories in this chat: only read, or read and changed, from the next message. */
export type ChatCodeMode = "read" | "change";

/** The confirmed choice. A save in flight or a failed one never moves it. */
export interface ChatCodeFacts {
  /** `null` while the host has not reported it. */
  mode: ChatCodeMode | null;
  /** The mode the running turn started with, only when that is certain. */
  runningMode?: ChatCodeMode;
  disabledReason?: string;
  saving?: boolean;
  error?: string;
  onMode?: (mode: ChatCodeMode) => void;
}

export interface ChatProfileGroupProps {
  chat: ChatProfileFacts;
}

const row: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  minHeight: 44,
  padding: "0 8px",
  cursor: "pointer",
  font: `400 12px/1.5 ${font.body}`,
  color: color.ink,
};
const group: CSSProperties = { margin: 0, padding: 0, border: 0, minWidth: 0 };
const heading: CSSProperties = {
  padding: "10px 8px 4px",
  font: `500 11px/1.5 ${font.mono}`,
  color: color.inkDim,
};

const note: CSSProperties = {
  margin: "4px 8px",
  font: `400 11px/1.55 ${font.body}`,
  color: color.inkDim,
  overflowWrap: "anywhere",
};

/**
 * One group of native radios with roving tab stops: only the checked radio is
 * a tab stop, the arrows move the selection, and a save in flight holds the
 * selection where it is.
 */
function Choices<T extends string>(p: {
  legend: string;
  /** The radios' marker, e.g. `data-profile`. */
  marker: `data-${string}`;
  options: readonly { value: T; label: string; description: string; more?: string }[];
  value: T | null;
  disabled: boolean;
  saving?: boolean;
  savingText: string;
  description: string;
  error?: string;
  onChoose?: (value: T) => void;
}) {
  const name = useId();
  const description = useId();
  return (
    <fieldset style={group} aria-describedby={description} aria-busy={p.saving || undefined}>
      <legend style={heading}>{p.legend}</legend>
      {p.options.map((option) => (
        <label
          key={option.value}
          style={{
            ...row,
            alignItems: "flex-start",
            padding: "8px",
            cursor: p.disabled ? "default" : "pointer",
          }}
        >
          <input
            {...{ [p.marker]: "" }}
            type="radio"
            name={name}
            value={option.value}
            checked={p.value === option.value}
            disabled={p.disabled}
            aria-disabled={p.saving || undefined}
            aria-describedby={`${name}-${option.value}`}
            tabIndex={p.value === option.value ? 0 : -1}
            style={{ accentColor: accent.amber.fill, flex: "none", marginTop: 3 }}
            onChange={() => {
              if (!p.saving && !p.disabled) p.onChoose?.(option.value);
            }}
            onKeyDown={(event) => {
              if (
                p.saving &&
                ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(event.key)
              )
                event.preventDefault();
            }}
          />
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <span style={{ display: "block" }}>{option.label}</span>
            <span id={`${name}-${option.value}`} style={{ display: "block", color: color.inkDim }}>
              {option.description}
              {option.more && p.value === option.value ? (
                <span style={{ display: "block", marginTop: 4 }}>{option.more}</span>
              ) : null}
            </span>
          </span>
        </label>
      ))}
      <p id={description} style={note}>
        {p.description}
      </p>
      <p
        role="status"
        style={{ margin: "4px 8px", font: `400 11px/1.55 ${font.body}`, color: color.inkDim }}
      >
        {p.saving ? p.savingText : ""}
      </p>
      {p.error ? (
        <p role="alert" style={{ ...note, color: color.ink }}>
          {p.error}
        </p>
      ) : null}
    </fieldset>
  );
}

const PROFILES = [
  {
    value: "governed",
    label: "Governed",
    description: "Edits the brain directly within its policy.",
  },
  {
    value: "strict",
    label: "Strict",
    description: "Read-only brain; edits go through server tools.",
  },
] as const;

const CODE_MODES = [
  {
    value: "read",
    label: "Read only",
    description: "Brain can look at code but not change it.",
  },
  {
    value: "change",
    label: "Read and change",
    description: "Brain can edit files. Each change is kept as a diff.",
    more: "A repository gets one diff per turn: tracked and new files, but not the steps in between or files your .gitignore skips. Other files each keep their own history. A record can be partial.",
  },
] as const;

/** The running turn's own mode is named only when it is certain; the group never implies it changed. */
function codeNote(code: ChatCodeFacts, running: boolean | undefined): string {
  if (code.disabledReason) return code.disabledReason;
  if (code.mode === null) return "Repository access is unknown.";
  if (!running) return "Applies from your next message.";
  return `${
    code.runningMode === "read"
      ? "This turn stays read only."
      : code.runningMode === "change"
        ? "This turn can still change files."
        : "This turn keeps the access it started with."
  } The change applies to your next message.`;
}

/**
 * The chat's profile (Governed or Strict, from the next turn), whether it may
 * change repositories, and its limits.
 *
 * `ModelPicker` draws it under `chat`, and the chat policy panel draws it as
 * its "This chat" slot (D59 P5). The picker's own focus and Tab handling find
 * the profile's radios by `input[data-profile]`; the repositories' radios are
 * `input[data-code-mode]`.
 */
export function ChatProfileGroup({ chat }: ChatProfileGroupProps) {
  const { code } = chat;
  return (
    <section aria-label="This chat" style={{ borderTop: `1px solid ${color.edge}`, marginTop: 8 }}>
      <Choices
        legend="This chat · from the next turn"
        marker="data-profile"
        options={PROFILES}
        value={chat.profile}
        disabled={Boolean(chat.disabledReason || !chat.onProfile || chat.profile === null)}
        saving={chat.saving}
        savingText="Saving profile…"
        description={
          chat.disabledReason ??
          (chat.profile === null
            ? "Profile facts are unknown."
            : chat.running
              ? "This turn keeps its profile. The change applies to the next one."
              : "Applies from the next turn.")
        }
        error={chat.error}
        onChoose={chat.onProfile}
      />
      {code ? (
        <div style={{ borderTop: `1px solid ${color.edge}`, marginTop: 8 }}>
          <Choices
            legend="Repositories in this chat"
            marker="data-code-mode"
            options={CODE_MODES}
            value={code.mode}
            disabled={Boolean(code.disabledReason || !code.onMode || code.mode === null)}
            saving={code.saving}
            savingText="Saving…"
            description={codeNote(code, chat.running)}
            error={code.error}
            onChoose={code.onMode}
          />
        </div>
      ) : null}
      <div
        className="bk-model-chat-limits"
        style={{ padding: "0 8px 4px", font: `400 11px/1.55 ${font.body}`, color: color.inkDim }}
      >
        <Disclosure label="Limits for this chat">
          {chat.limits?.length ? (
            <dl style={{ margin: 0 }}>
              {chat.limits.map((limit) => (
                <div key={limit.name} style={{ marginBottom: 8, overflowWrap: "anywhere" }}>
                  <dt style={{ color: color.ink }}>{limit.name}</dt>
                  <dd style={{ margin: 0 }}>
                    {limit.value}
                    {limit.onHit ? ` · ${limit.onHit}` : ""}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p style={{ margin: 0 }}>Limits are unknown until the host reports them.</p>
          )}
        </Disclosure>
      </div>
    </section>
  );
}

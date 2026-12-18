import { useId, type CSSProperties, type ReactNode } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { Icon } from "../primitives/Icon.js";
import { color, font, token } from "../var-tokens.js";

/**
 * Keep in brain (#5704): the way a file the agent built in scratch gets out of
 * scratch before it is cleared. Two presentational pieces, both props in and
 * callbacks out:
 *
 * - `ScratchFileNotice` sits in the file viewer's header for a scratch file: its
 *   temporary status ("Temporary — kept for 7 days") beside the Keep action.
 * - `KeepInBrainForm` is the body of the keep dialog: the folder and the name,
 *   the path they make, and what happened (saving, an existing file to
 *   confirm, a refusal, the kept file).
 *
 * `KEEP_IN_BRAIN_SHARE_OPTION` is the copy of the Share menu's entry, so the
 * menu and the header name the action in the same words.
 */

/** The Share menu entry for a scratch file. */
export const KEEP_IN_BRAIN_SHARE_OPTION = {
  label: "Keep in brain…",
  hint: "Copy it out of scratch before it is cleared",
} as const;

export interface ScratchFileNoticeProps {
  /** How long scratch keeps a file; the server prunes after seven days. */
  days?: number;
  onKeep: () => void;
}

/** A scratch file's temporary status and the Keep action, for the viewer header. */
export function ScratchFileNotice({ days = 7, onKeep }: ScratchFileNoticeProps) {
  const row: CSSProperties = {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 12,
    rowGap: 8,
    minWidth: 0,
  };
  const status: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    font: `500 11px/1.4 ${font.mono}`,
    color: color.inkMute,
  };
  return (
    <div data-bk-scratch-notice="" style={row}>
      <span style={status}>
        <Icon icon="deadline" size={13} />
        <span>Temporary — kept for {days} days</span>
      </span>
      <Button
        label="Keep in brain…"
        tone="ghost"
        size="sm"
        icon="folder"
        block={false}
        reach
        onClick={onKeep}
      />
    </div>
  );
}

/** Where the keep dialog is. */
export type KeepInBrainState =
  | { kind: "editing" }
  | { kind: "saving" }
  /** A file already has the chosen path: the owner replaces it or picks another name. */
  | { kind: "exists" }
  /** The host refused; `message` says why in the owner's terms. */
  | { kind: "refused"; message: string }
  /** The file is in the brain at `path`; `note` adds what is still pending, if anything. */
  | { kind: "kept"; path: string; note?: string };

export interface KeepInBrainFormProps {
  /** The scratch path the file is copied from. */
  source: string;
  /** Brain-relative folder, without a trailing slash; empty means the brain's root. */
  folder: string;
  name: string;
  state: KeepInBrainState;
  onFolderChange: (folder: string) => void;
  onNameChange: (name: string) => void;
  /** Keep at the chosen path; never replaces an existing file. */
  onKeep: () => void;
  /** Replace the existing file, after the owner saw that one is there. */
  onReplace: () => void;
  onCancel: () => void;
  /** Open the kept file; offered once it is kept. */
  onOpen?: () => void;
}

/** The brain path a folder and a name make. */
export function keepInBrainPath(folder: string, name: string): string {
  const dir = folder.trim().replace(/^\/+|\/+$/g, "");
  const file = name.trim();
  return dir ? `${dir}/${file}` : file;
}

function Field(p: {
  label: string;
  hint?: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const label: CSSProperties = {
    display: "block",
    marginBottom: 6,
    font: `600 10.5px/1.3 ${font.mono}`,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
    color: color.inkMute,
  };
  const well: CSSProperties = {
    display: "flex",
    alignItems: "center",
    background: token("inset-well-bg"),
    border: `1px solid ${color.edge}`,
    borderRadius: 11,
    padding: "0 12px",
  };
  const input: CSSProperties = {
    flex: 1,
    minWidth: 0,
    width: "100%",
    minHeight: 44,
    margin: 0,
    padding: 0,
    border: 0,
    background: "none",
    font: `400 13px/1.4 ${font.mono}`,
    color: color.ink,
  };
  return (
    <div>
      <label htmlFor={id} style={label}>
        {p.label}
      </label>
      <div className="bk-field" style={well}>
        <input
          id={id}
          className="bk-keep-input"
          style={input}
          type="text"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={p.value}
          placeholder={p.placeholder}
          disabled={p.disabled}
          aria-describedby={p.hint ? hintId : undefined}
          onChange={(event) => p.onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            p.onSubmit();
          }}
        />
      </div>
      {p.hint ? (
        <p
          id={hintId}
          style={{
            margin: "6px 2px 0",
            font: `400 11.5px/1.45 ${font.body}`,
            color: color.inkMute,
          }}
        >
          {p.hint}
        </p>
      ) : null}
    </div>
  );
}

/** The keep dialog's body: folder, name, the path they make, and the outcome. */
export function KeepInBrainForm(p: KeepInBrainFormProps) {
  const path = keepInBrainPath(p.folder, p.name);
  const busy = p.state.kind === "saving";
  const done = p.state.kind === "kept";
  const fieldsLocked = busy || done;
  const named = p.name.trim().length > 0;
  // Enter keeps only where the Keep button would: never a replace, never while saving.
  const submit = () => {
    if (named && (p.state.kind === "editing" || p.state.kind === "refused")) p.onKeep();
  };
  const mono: CSSProperties = {
    font: `400 12px/1.45 ${font.mono}`,
    color: color.ink,
    overflowWrap: "anywhere",
  };
  const caption: CSSProperties = {
    font: `600 10.5px/1.3 ${font.mono}`,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
    color: color.inkMute,
  };

  let outcome: ReactNode = null;
  if (p.state.kind === "exists")
    outcome = (
      <Callout
        variant="boxed"
        tone="amber"
        icon="attention"
        text="A file already has that name. Replace it, or choose another name."
      />
    );
  else if (p.state.kind === "refused")
    outcome = <Callout variant="boxed" tone="red" icon="failed" text={p.state.message} />;
  else if (p.state.kind === "kept")
    outcome = (
      <Callout variant="boxed" tone="teal" icon="resolved">
        <span>
          Kept at <span style={mono}>{p.state.path}</span>. It stays when scratch is cleared.
          {p.state.note ? ` ${p.state.note}` : ""}
        </span>
      </Callout>
    );

  const actions: ReactNode =
    p.state.kind === "kept" ? (
      <>
        {p.onOpen ? (
          <Button label="Open" tone="primary" size="md" block={false} onClick={p.onOpen} />
        ) : null}
        <Button label="Done" tone="ghost" size="md" block={false} onClick={p.onCancel} />
      </>
    ) : p.state.kind === "exists" ? (
      <>
        <Button label="Replace it" tone="danger" size="md" block={false} onClick={p.onReplace} />
        <Button label="Cancel" tone="ghost" size="md" block={false} onClick={p.onCancel} />
      </>
    ) : (
      <>
        <Button
          label={busy ? "Keeping…" : "Keep"}
          tone="primary"
          size="md"
          block={false}
          disabled={busy || !named}
          onClick={p.onKeep}
        />
        <Button
          label="Cancel"
          tone="ghost"
          size="md"
          block={false}
          disabled={busy}
          onClick={p.onCancel}
        />
      </>
    );

  return (
    <div
      data-bk-keep-form=""
      data-state={p.state.kind}
      aria-busy={busy || undefined}
      style={{ display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}
    >
      <div>
        <div style={caption}>From scratch</div>
        <div style={{ ...mono, marginTop: 4, color: color.inkMute }}>{p.source}</div>
      </div>
      <Field
        label="Folder"
        hint="Inside the brain. Leave empty for the top level; a new folder is created."
        value={p.folder}
        placeholder="deliverables"
        disabled={fieldsLocked}
        onChange={p.onFolderChange}
        onSubmit={submit}
      />
      <Field
        label="Name"
        value={p.name}
        placeholder="file name"
        disabled={fieldsLocked}
        onChange={p.onNameChange}
        onSubmit={submit}
      />
      <div>
        <div style={caption}>Kept at</div>
        <div data-bk-keep-path="" style={{ ...mono, marginTop: 4 }}>
          {named ? path : "—"}
        </div>
      </div>
      <div role={p.state.kind === "refused" ? "alert" : "status"} aria-live="polite">
        {outcome}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 9 }}>{actions}</div>
    </div>
  );
}

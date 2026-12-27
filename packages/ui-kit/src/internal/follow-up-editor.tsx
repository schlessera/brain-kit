import { useId, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";

import type { PendingFollowUpEdit } from "../chrome/PendingFollowUps.js";
import { Button } from "../primitives/Button.js";

interface FollowUpEditorProps {
  edit: PendingFollowUpEdit;
  /** What it is called in the field's name: `pending follow-up 2 of 3`. */
  of: string;
  /** The sheet starts here, with the caret in the text. */
  autoFocus: boolean;
  onChange?: (text: string) => void;
  onSave?: () => void;
  onCancel?: () => void;
  onMove?: () => void;
  /** The row's own control, left of Cancel and Save. */
  children?: ReactNode;
}

const toEnd = (field: HTMLTextAreaElement) =>
  field.setSelectionRange(field.value.length, field.value.length);

/** The one thing about the draft the reader has to know, in the order it matters. */
function note(edit: PendingFollowUpEdit): string | undefined {
  if (edit.left) return edit.left;
  if (edit.problem) return edit.problem;
  if (edit.empty && !edit.busy)
    return "A message needs some text. Delete it if you no longer want it.";
  return undefined;
}

/**
 * A pending follow-up's text, open for editing in its row (#6571). The caller
 * owns the draft and what Save means; this keeps the caret, the focus and the
 * words that go with them. One whose follow-up has left the queue keeps its
 * field, caret included, with other actions under it.
 */
export function FollowUpEditor(p: FollowUpEditorProps) {
  const { edit } = p;
  const field = useRef<HTMLTextAreaElement>(null);
  const base = useId();
  const opening = edit.busy === "opening";
  const saving = edit.busy === "saving";
  const left = edit.left !== undefined;
  const message = note(edit);

  // The control that opened it is gone with the row it was in.
  useLayoutEffect(() => {
    field.current!.focus();
    toEnd(field.current!);
  }, []);
  // The whole text took the place of an empty field.
  useLayoutEffect(() => {
    if (!opening && document.activeElement === field.current) toEnd(field.current!);
  }, [opening]);

  // Save and Cancel go with the follow-up they were for. A focused one leaves
  // its focus to the text that is still here.
  useLayoutEffect(() => {
    const here = field.current!;
    if (left && !here.closest("dialog")?.contains(document.activeElement)) here.focus();
  }, [left]);

  function keys(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!left && !edit.busy && !edit.empty) p.onSave?.();
  }

  return (
    <div className="bk-pending-edit" data-pending-edit={left ? "left" : (edit.busy ?? "")}>
      <div className="bk-field bk-pending-field">
        <textarea
          ref={field}
          className="bk-pending-input"
          data-autofocus={p.autoFocus ? "" : undefined}
          aria-label={left ? "Your unsaved text" : `Text of ${p.of}`}
          aria-describedby={
            [message && `${base}-note`, edit.changedTo !== undefined && `${base}-now`]
              .filter(Boolean)
              .join(" ") || undefined
          }
          aria-busy={opening || undefined}
          placeholder={opening ? "Loading the whole text…" : undefined}
          rows={2}
          value={edit.draft}
          readOnly={edit.busy !== undefined || !p.onChange}
          onChange={(e) => p.onChange?.(e.currentTarget.value)}
          onKeyDown={keys}
        />
      </div>
      {edit.changedTo !== undefined && !left ? (
        <div id={`${base}-now`} className="bk-pending-now" data-pending-now="">
          <span>Changed somewhere else. Saving replaces this text:</span>
          <blockquote tabIndex={0}>{edit.changedTo}</blockquote>
        </div>
      ) : null}
      {message ? (
        <div
          id={`${base}-note`}
          className="bk-pending-note"
          data-pending-note=""
          data-tone={edit.left || edit.problem ? "amber" : undefined}
        >
          {message}
        </div>
      ) : null}
      <div className="bk-pending-actions">
        {p.children}
        {left ? (
          <>
            <Button
              key="discard"
              label="Discard"
              tone="ghost"
              size="sm"
              block={false}
              style={ACTION}
              onClick={() => p.onCancel?.()}
            />
            <Button
              key="move"
              label="Move to composer"
              size="sm"
              block={false}
              style={ACTION}
              onClick={() => p.onMove?.()}
            />
          </>
        ) : (
          <>
            <Button
              key="cancel"
              label="Cancel"
              tone="ghost"
              size="sm"
              block={false}
              style={ACTION}
              disabled={saving}
              onClick={() => p.onCancel?.()}
            />
            <Button
              key="save"
              label={saving ? "Saving…" : "Save"}
              size="sm"
              block={false}
              style={ACTION}
              disabled={edit.empty || opening}
              // It keeps its focus while the host answers, and does nothing.
              ariaDisabled={saving}
              onClick={() => {
                if (!saving) p.onSave?.();
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}

const ACTION = { minHeight: 44, minWidth: 72 } as const;

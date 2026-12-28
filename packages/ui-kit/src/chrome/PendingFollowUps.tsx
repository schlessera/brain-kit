import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import type {
  CSSProperties,
  FocusEvent,
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  ReactElement,
} from "react";

import { edgeFor, focusEdge, focusSibling, useRoving } from "../internal/roving.js";
import { FollowUpEditor } from "../internal/follow-up-editor.js";
import { useKeyboardInset } from "../internal/keyboard-inset.js";
import { PLACE, usePendingMove, type PendingFollowUpPlace } from "../internal/pending-move.js";
import { useStripFocus, useStripSheet } from "../internal/strip-sheet.js";
import { SheetDialog } from "../internal/sheet-dialog.js";
import { InlineToast } from "../conversation/InlineToast.js";
import { Icon } from "../primitives/Icon.js";
import { IconButton } from "../primitives/IconButton.js";
import { ListRow } from "../rows/ListRow.js";
import { accent, color } from "../var-tokens.js";
import type { Tone } from "../types.js";

export type { PendingFollowUpPlace } from "../internal/pending-move.js";

/**
 * One message the open session has queued and the agent has not received yet
 * (#1002), as the caller knows it. `text` is the message in full; `label` is
 * #1004's few-word label, and without one the pill prints the start of the
 * text ({@link followUpLabel}).
 */
export interface PendingFollowUp {
  id: string;
  text: string;
  label?: string;
  /**
   * What is still under way for it, so it cannot be changed right now:
   * `sending` until the host has it, `deleting` until the host answers.
   */
  busy?: "sending" | "deleting";
  /** Its text can be edited (#6571). Without it the row offers no edit. */
  editable?: boolean;
}

/** The open edit of one follow-up's text (#6571), as the caller holds it. */
export interface PendingFollowUpEdit {
  /** The follow-up. With `left` it is not in `followUps` any more. */
  id: string;
  draft: string;
  /** Read-only: `opening` until its whole text is here, `saving` until the host answers. */
  busy?: "opening" | "saving";
  /** There is something in `draft` that is saved nowhere. */
  dirty?: boolean;
  /** `draft` cannot be sent: it has no text, and the follow-up carries nothing else. */
  empty?: boolean;
  /** Why the last save did not happen. */
  problem?: string;
  /** What its text is now, after it was changed somewhere else under this edit. */
  changedTo?: string;
  /** What became of the follow-up when it left before the draft was saved. The draft can be moved or discarded. */
  left?: string;
}

export interface PendingFollowUpsProps {
  /** In the order they run, the next one first; none draws no pill at all. */
  followUps: readonly PendingFollowUp[];
  /** The composer is focused with the soft keyboard up: one 44px summary. */
  keyboardOpen?: boolean;
  /**
   * The group's polite announcement: `Follow-up queued`, `Follow-up sent to
   * the agent`, `Follow-up dropped: {reason}`. A new `announcementKey`
   * repeats the same words.
   */
  announcement?: string;
  announcementKey?: number | string;
  /**
   * Ask to delete one follow-up (#6568). It stays listed until the caller
   * takes it out of `followUps`. Without it the list is read-only.
   */
  onDelete?: (id: string) => void;
  /**
   * Open an edit of one `editable` follow-up (#6571). The caller answers with
   * `edit`; one edit is open at a time.
   */
  onEdit?: (id: string) => void;
  edit?: PendingFollowUpEdit;
  onEditChange?: (text: string) => void;
  onEditSave?: () => void;
  /** Give the edit up: Cancel, Discard, or the list closed with nothing typed. */
  onEditCancel?: () => void;
  /** Take the text of an edit whose follow-up left to the composer. Focus is then the caller's. */
  onEditMove?: () => void;
  /**
   * Ask for one follow-up to run at another place (#6569). The caller answers
   * with `followUps` in the new order; until then the row is where it was.
   * Without it, or with fewer than two that the host has, none can be moved.
   */
  onMove?: (id: string, to: PendingFollowUpPlace) => void;
  /**
   * The queue waits for an edit of this follow-up, made here or somewhere
   * else, and goes on by itself in this many seconds.
   */
  waiting?: { id: string; seconds: number };
  /** Why the last change was refused, shown above the open list. */
  notice?: string;
  /** The reader is done with `notice`: they dismissed it, or the list that showed it. */
  onNoticeDismiss?: () => void;
}

/** A label that is the start of the prompt: its first few words. */
export function followUpLabel(text: string, words: number = 5): string {
  const all = text.trim().split(/\s+/).filter(Boolean);
  if (all.length === 0) return "Follow-up";
  const head = all.slice(0, words).join(" ");
  return all.length > words ? `${head}…` : head;
}

const BUSY_WORDS = { sending: "Sending…", deleting: "Deleting…" } as const;
const EDIT_WORDS = { opening: "Loading…", saving: "Saving…" } as const;

const labelOf = (f: PendingFollowUp) => f.label?.trim() || followUpLabel(f.text);

/** `1:42`: how long the queue still waits. */
const clock = (seconds: number) => {
  const left = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
};

/** The group's roving items: each pill's ListRow and each summary button. */
const ITEM = '[data-pill][role="button"], [data-pending-summary]';

type Reveal = { id: string; via: "hover" | "focus" | "tap" } | null;

const noopSubscribe = () => () => {};
const isClient = () => typeof document !== "undefined" && document.body !== null;
const isServer = () => false;

/**
 * Pending follow-ups: the right half of the shared row above the composer
 * (D52 §3, #1002). A message sent while its session is busy waits here, not in
 * the transcript, until the agent takes it. Presentational: the caller owns
 * the list, what "taken" means and the words it announces.
 *
 * - **None** draws no pill, so the {@link ComposerRow} half stays empty.
 * - **One or two** draw one 44px pill each, 6px apart, the next on top: 44 or
 *   94px. Each prints its label and `pending`, neutral, with the `◷` icon:
 *   waiting is not a problem, so it is neither amber nor red.
 * - **Three or more** draw the next one's pill and a `+3 pending` summary that
 *   opens the `Pending follow-ups` sheet: every queued message in full, in
 *   the order they run, numbered `1 of 4`, read-only.
 * - **`keyboardOpen`** collapses the half to one 44px summary, `◷ 2 pending`
 *   (a single one reads `1 pending`), which opens the same sheet.
 *
 * **Deleting** (`onDelete`, #6568). Each row of the sheet then carries a 44px
 * delete control named for its follow-up, and activating any pill opens the
 * sheet at that follow-up, so one or two can be deleted as well as many. The
 * row stays until the caller removes it and says `Deleting…` meanwhile. Focus
 * then goes to the row that takes its place, never to that row's own delete
 * control, so a repeated key deletes nothing more. A refusal is the caller's
 * `notice`, above the list.
 *
 * **Editing** (`onEdit`, #6571). An `editable` row also carries a 44px edit
 * control, which opens its text in place: a field with the caret at its end,
 * and Save and Cancel under it. Ctrl or ⌘ with Enter saves. Focus returns to
 * the row on either. Closing the list gives up an edit with nothing typed and
 * keeps one that has: its pill then reads `unsaved`, and the list opens at it.
 * While the queue waits for an edit, its row and its pill say so on every
 * client, with the time left; nothing announces the countdown. An edit whose
 * follow-up left before it was saved stays as a first row, and a first pill,
 * of its own: the text can be moved to the composer or discarded. The sheet
 * keeps its content above a soft keyboard while the field is open.
 *
 * **Reordering** (`onMove`, #6569), with two or more. Each row starts with a
 * 44px handle, which drags it. A tap on the handle, or Enter or Space, picks
 * the row up instead: a tap on another row then gives it that place, the
 * arrows, Home and End show it at another and Enter or Space leaves it there,
 * and Esc, its handle or a tap on itself puts it back. The other controls are
 * out of the way meanwhile. Alt with an arrow moves the focused row one place
 * at once. A region of the sheet's own announces each step and the new
 * position. A row under way keeps its focus, and one being edited has no
 * handle; others move around it.
 *
 * **A pill's full text** is a popover above it, at most 280px wide and never
 * wider than its half, selectable, `ink` on `raised`. With a pointer it opens
 * on hover or keyboard focus and closes on leave or blur; on touch a tap opens
 * it, and another tap, a tap outside or Esc closes it; Enter or Space toggles
 * it. With a change to offer, a tap, a click, Enter and Space open the sheet instead,
 * which shows the same text; the focus it gives back on closing opens no
 * popover. The text is always the pill's `aria-describedby`. It reveals content,
 * never state, effect or cost, and nothing in it sends, cancels or navigates.
 *
 * **Keyboard.** One tab stop, `role="group"` named `Pending follow-ups`: arrows
 * rove (wrapping, never across the gutter), Home and End go to the ends. The
 * sheet follows the kit's modal rule and returns focus to its summary, or,
 * from the keyboard-open summary, to the composer with its caret restored.
 * When the last follow-up left while it was open, focus goes to the nearest
 * element around the group that takes it.
 *
 * **Announcements** go through the group's own polite live region, portalled
 * to `<body>` so it outlives the row: the last pill leaving still announces.
 * The open sheet is modal and silences everything outside it, so it carries a
 * region of its own for what is announced while it is open.
 *
 * Nothing animates and nothing has a transition (D22's one ambient animation
 * is the filament).
 */
export function PendingFollowUps(p: PendingFollowUpsProps) {
  const edit = p.edit;
  // An edit whose follow-up is gone is listed first, on its own. The host can
  // still list the follow-up while it hands it to the agent.
  const lost = edit?.left === undefined ? undefined : edit;
  const followUps = lost ? p.followUps.filter((f) => f.id !== lost.id) : p.followUps;
  const total = followUps.length;
  const entries: readonly PendingFollowUp[] = lost
    ? [{ id: lost.id, text: lost.draft }, ...followUps]
    : followUps;
  const changeable =
    p.onDelete !== undefined || p.onEdit !== undefined || (p.onMove !== undefined && total > 1);
  const group = useRef<HTMLDivElement>(null);
  const { sheet, setSheet, openFromKeyboardSummary, dismiss } = useStripSheet({
    group,
    item: ITEM,
  });
  // The focus a closing sheet hands back reveals nothing: the sheet has just
  // shown that text, and the popover would cover a notice above the row. The
  // hook's effect above moves the focus before this one ends the return.
  const returning = useRef(false);
  const close = useCallback(() => {
    returning.current = true;
    dismiss();
  }, [dismiss]);
  useEffect(() => {
    if (!sheet) returning.current = false;
  }, [sheet]);
  const [reveal, setReveal] = useState<Reveal>(null);
  const pointer = useRef<string | null>(null);
  const base = useId();
  const announced = String(p.announcementKey ?? p.announcement ?? "");
  // The follow-up the sheet opens at, and what had been announced by then: a
  // live region that is drawn with old words in it can read them again.
  const [opened, setOpened] = useState<{ id: string | null; announced: string }>({
    id: null,
    announced: "",
  });
  const said = sheet !== null && announced !== opened.announced;

  const list = useRef<HTMLOListElement>(null);
  // What the host does not have yet cannot move: the others move around it.
  const queued = followUps.filter((f) => f.busy !== "sending");
  const move = usePendingMove({
    list,
    rows: queued.map((f) => ({
      id: f.id,
      label: labelOf(f),
      fixed: f.busy !== undefined || f.id === edit?.id,
      place: followUps.indexOf(f) + 1,
    })),
    total,
    opening: sheet,
    onMove: p.onMove,
  });
  const listed = [
    ...entries.slice(0, entries.length - total),
    ...followUps.map((f) => {
      const at = queued.indexOf(f);
      return at === -1 ? f : queued.find((other) => other.id === move.order[at])!;
    }),
  ];

  const drawnCount = entries.length;
  const mode =
    drawnCount === 0
      ? "none"
      : p.keyboardOpen
        ? "keyboard"
        : drawnCount <= 2
          ? "pills"
          : "overflow";
  const itemCount =
    mode === "none" ? 0 : mode === "keyboard" ? 1 : mode === "pills" ? drawnCount : 2;
  const roving = useRoving(
    Array.from({ length: itemCount }, () => true),
    0,
  );

  // The last follow-up left while the sheet was open: close as a dismissal.
  const empty = drawnCount === 0;
  useEffect(() => {
    if (empty && sheet) close();
  }, [empty, sheet, close]);

  // A row that leaves takes its focus with it. This runs before the sheet
  // re-seats lost focus on its first row.
  const focused = useRef<{ id: string; index: number } | null>(null);
  const ids = listed.map((f) => f.id).join("\n");
  useLayoutEffect(() => {
    const was = focused.current;
    const here = list.current;
    if (!was || !here) return;
    const index = ids.split("\n").indexOf(was.id);
    if (index !== -1) {
      was.index = index;
      return;
    }
    focused.current = null;
    if (here.closest("dialog")?.contains(document.activeElement)) return;
    const rows = here.querySelectorAll<HTMLElement>("[data-pending-row]");
    rows[Math.min(was.index, rows.length - 1)]?.focus();
  }, [ids]);

  // An edit that ends takes its field and its controls with it. Its row, or
  // the one in its place, gets the focus they had.
  const editing = edit?.id;
  const edited = useRef(editing);
  useLayoutEffect(() => {
    const was = edited.current;
    edited.current = editing;
    const here = list.current;
    if (was === undefined || editing !== undefined || !here) return;
    if (here.closest("dialog")?.contains(document.activeElement)) return;
    const rows = here.querySelectorAll<HTMLElement>("[data-pending-row]");
    const index = ids.split("\n").indexOf(was);
    rows[index === -1 ? 0 : index]?.focus();
  }, [editing, ids]);
  const lift = useKeyboardInset(sheet !== null && edit !== undefined);
  // The keyboard took the room its row had.
  useLayoutEffect(() => {
    if (lift > 0)
      list.current?.querySelector("[data-pending-edit]")?.scrollIntoView({ block: "nearest" });
  }, [lift]);

  // A revealed follow-up that leaves takes its popover with it.
  const shown = mode === "pills" ? entries : entries.slice(0, 1);
  const shownIds = shown.map((f) => f.id);
  const revealedGone = reveal !== null && (mode === "keyboard" || !shownIds.includes(reveal.id));
  if (revealedGone) setReveal(null);

  // A tap outside closes a popover a tap opened. Blur covers most of it, but
  // a tap on something that cannot take focus moves no focus at all.
  const tapped = reveal?.via === "tap" ? reveal.id : null;
  useEffect(() => {
    if (!tapped) return;
    const outside = (e: globalThis.PointerEvent) => {
      const wrap = group.current?.querySelector(`[data-follow-up="${CSS.escape(tapped)}"]`);
      if (wrap && e.target instanceof Node && wrap.contains(e.target)) return;
      setReveal(null);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [tapped]);

  // A follow-up the agent takes removes its pill; a focused item that goes
  // takes focus to <body>, so while focus was in the group its stop takes it
  // back.
  const drawn = `${mode}:${shownIds.join("\n")}`;
  const groupFocusProps = useStripFocus({ group, item: ITEM, drawn, sheet, roving });

  // The live region is portalled on the client: there is no document to
  // portal into while rendering on a server.
  const mounted = useSyncExternalStore(noopSubscribe, isClient, isServer);
  const live = mounted
    ? createPortal(
        <div className="bk-sr-only" aria-live="polite" data-pending-live="">
          {/* An emptied sheet takes its own region with it. This one was inert
           * under it, so it gets the words once the sheet has gone. */}
          {p.announcement && !(empty && sheet) ? (
            <span key={announced}>{p.announcement}</span>
          ) : null}
        </div>,
        document.body,
      )
    : null;

  if (mode === "none") return live;

  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape" && reveal) {
      e.preventDefault();
      e.stopPropagation();
      setReveal(null);
      return;
    }
    const from = e.target as HTMLElement;
    if (!from.matches(ITEM)) return;
    const edge = edgeFor(e.key);
    const delta =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!edge && !delta) return;
    e.preventDefault();
    if (edge) focusEdge(from, edge, ITEM, "[data-pending-follow-ups]");
    else focusSibling(from, delta, ITEM, "[data-pending-follow-ups]");
  }

  const holdFocus = (e: MouseEvent<HTMLButtonElement>) => e.preventDefault();
  /** The sheet opens at `id`, or at its first row. */
  function opening(id: string | null) {
    setReveal(null);
    setOpened({ id, announced });
  }
  function openFrom(el: HTMLElement | null, id: string | null = null) {
    opening(id);
    setSheet({ returnTo: el, selection: null });
  }
  function dismissSheet() {
    close();
    if (p.notice) p.onNoticeDismiss?.();
    // Nothing typed, nothing to keep; a save under way has its answer to come.
    if (edit && !lost && !edit.dirty && edit.busy !== "saving") p.onEditCancel?.();
  }
  function moveEdit() {
    // The composer takes the focus with the text, so none is given back.
    setSheet(null);
    p.onEditMove?.();
  }
  const unsaved = edit?.dirty === true;
  /** What a pill prints of its follow-up's state, and what it is called for it. */
  function stateOf(f: PendingFollowUp): { word: string; tone: Tone; said: string } {
    if (f.id === lost?.id)
      return { word: "not sent", tone: "amber", said: `Unsaved edit. ${lost.left}` };
    const held = p.waiting?.id === f.id ? ` · ${clock(p.waiting.seconds)}` : "";
    if (edit?.id === f.id && unsaved)
      return { word: `unsaved${held}`, tone: "amber", said: "Your edit of it is not saved." };
    if (held)
      return {
        word: `editing${held}`,
        tone: "neutral",
        said: "The queue waits for an edit of it.",
      };
    return { word: "pending", tone: "neutral", said: "Not yet received by the agent." };
  }
  /** The wait, in the summary that stands for the follow-up it is about. */
  const summed = p.waiting && (mode === "keyboard" || shown[0]!.id !== p.waiting.id);
  const wait = summed ? ` · ${clock(p.waiting!.seconds)}` : "";
  const WAITS = "The queue waits for an edit.";
  let items: ReactElement[];
  if (mode === "keyboard") {
    items = [
      <button
        key="summary"
        type="button"
        className="bk-row bk-pill"
        data-pending-summary="keyboard"
        aria-haspopup="dialog"
        aria-expanded={sheet !== null}
        aria-label={[
          total > 0 ? `${total} pending ${total === 1 ? "follow-up" : "follow-ups"}.` : "",
          unsaved ? "One edit is not saved." : wait ? WAITS : "",
          "Open list.",
        ]
          .filter(Boolean)
          .join(" ")}
        tabIndex={roving.tabIndexFor(0)}
        onFocus={() => roving.onItemFocus(0)}
        onMouseDown={holdFocus}
        onClick={(e) => {
          opening(null);
          openFromKeyboardSummary(e.currentTarget);
        }}
        style={{ "--hv-bg": color.raised } as CSSProperties}
      >
        <Icon icon="later" size={15} color={accent.neutral.ink} />
        <span className="bk-pill-text">
          <span className="bk-pill-title">
            {total === 0 ? "Unsaved edit" : `${total} pending${wait}`}
          </span>
        </span>
        {/* The time left takes its room: both do not fit beside a count at 320px. */}
        {wait ? null : <Icon icon="next" size={14} color={color.inkMute} />}
      </button>,
    ];
  } else {
    items = shown.map((f, i) => {
      const isLost = f.id === lost?.id;
      const label = isLost ? "Unsaved edit" : labelOf(f);
      const at = lost ? i : i + 1;
      const state = stateOf(f);
      const textId = `${base}-text-${i}`;
      const open = reveal?.id === f.id;
      const activate = () => {
        const via = pointer.current;
        pointer.current = null;
        if (changeable) {
          const wrap = group.current?.querySelector(`[data-follow-up="${CSS.escape(f.id)}"]`);
          openFrom(wrap?.querySelector<HTMLElement>("[data-pill]") ?? null, f.id);
          return;
        }
        // A mouse already revealed it on hover; its click changes nothing.
        if (via === "mouse") return;
        setReveal(open ? null : { id: f.id, via: via ? "tap" : "focus" });
      };
      return (
        <div
          key={f.id}
          className="bk-follow-up"
          data-follow-up={f.id}
          onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
            pointer.current = e.pointerType;
          }}
          onPointerEnter={(e: PointerEvent<HTMLDivElement>) => {
            if (e.pointerType === "mouse") setReveal({ id: f.id, via: "hover" });
          }}
          onPointerLeave={(e: PointerEvent<HTMLDivElement>) => {
            if (e.pointerType === "mouse")
              setReveal((r) => (r?.id === f.id && r.via === "hover" ? null : r));
          }}
          onFocus={(e: FocusEvent<HTMLDivElement>) => {
            if (returning.current) return;
            // Keyboard focus reveals; the focus a tap brings does not, or the
            // tap's own toggle would close what the focus opened.
            if ((e.target as HTMLElement).matches?.(":focus-visible"))
              setReveal({ id: f.id, via: "focus" });
          }}
          onBlur={(e: FocusEvent<HTMLDivElement>) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setReveal((r) => (r?.id === f.id && r.via !== "hover" ? null : r));
          }}
        >
          <ListRow
            density="pill"
            icon={state.tone === "amber" ? "edit" : "later"}
            iconTone={state.tone}
            title={label}
            value={state.word}
            valueTone={state.tone}
            name={`${isLost ? "" : `Pending follow-up ${at} of ${total}: ${label}. `}${state.said}${changeable ? " Open list." : ""}`}
            describedBy={textId}
            tabStop={roving.stop === i}
            onFocus={() => roving.onItemFocus(i)}
            onClick={activate}
          />
          <div id={textId} className="bk-follow-up-text" data-follow-up-text="" hidden={!open}>
            <div className="bk-follow-up-box">{f.text}</div>
          </div>
        </div>
      );
    });
    if (mode === "overflow") {
      const rest = drawnCount - 1;
      const inRest = unsaved && edit?.id !== shown[0]!.id;
      items.push(
        <button
          key="summary"
          type="button"
          className="bk-row bk-pill"
          data-pending-summary="overflow"
          aria-haspopup="dialog"
          aria-expanded={sheet !== null}
          aria-label={`${rest} pending follow-ups.${inRest ? " One has an edit that is not saved." : wait ? ` ${WAITS}` : ""} Open list.`}
          tabIndex={roving.tabIndexFor(1)}
          onFocus={() => roving.onItemFocus(1)}
          onClick={(e) => openFrom(e.currentTarget)}
          style={{ "--hv-bg": color.raised } as CSSProperties}
        >
          <span className="bk-pill-text">
            <span className="bk-pill-title">
              {`+${rest} ${inRest ? "· unsaved edit" : "pending"}${wait}`}
            </span>
          </span>
        </button>,
      );
    }
  }

  return (
    <>
      <div
        ref={group}
        role="group"
        aria-label="Pending follow-ups"
        className="bk-pill-group"
        data-pending-follow-ups=""
        onKeyDown={keys}
        {...groupFocusProps}
      >
        {items}
      </div>
      {live}
      {sheet ? (
        <SheetDialog
          title="Pending follow-ups"
          subtitle={
            total > 0
              ? `Not yet received by the agent.${move.enabled ? " Drag or tap to reorder." : ""}`
              : undefined
          }
          lift={lift}
          stops="[data-pending-row]"
          // A dismissed notice takes focus with it, as a row does.
          itemsKey={`${ids}\n${p.notice ?? ""}`}
          onDismiss={dismissSheet}
          scrimAttr="data-pending-scrim"
          sheetAttr="data-pending-sheet"
          className="bk-pending-sheet"
        >
          <div className="bk-sr-only" aria-live="polite" data-pending-sheet-live="">
            {said && p.announcement ? <span key={announced}>{p.announcement}</span> : null}
          </div>
          <div className="bk-sr-only" aria-live="polite" data-pending-move-live="">
            {move.said ? <span key={move.said.count}>{move.said.words}</span> : null}
          </div>
          {p.notice ? (
            <div className="bk-pending-notice" data-pending-notice="">
              <InlineToast
                text={p.notice}
                target=""
                effect=""
                tone="amber"
                icon="attention"
                undoLabel={p.onNoticeDismiss ? "Dismiss" : ""}
                onUndo={p.onNoticeDismiss}
                announce={false}
              />
            </div>
          ) : null}
          <ol
            ref={list}
            className="bk-pending-list"
            aria-label="Pending follow-ups, in the order they run"
            data-movable={move.enabled ? "" : undefined}
            data-placing={move.moving && !move.dragging ? "" : undefined}
            {...move.listProps}
          >
            {listed.map((f, i) => {
              const at = lost ? i : i + 1;
              const isLost = f.id === lost?.id;
              const of = `pending follow-up ${at} of ${total}`;
              const mine = edit?.id === f.id ? edit : undefined;
              const held = p.waiting?.id === f.id ? p.waiting : undefined;
              const start = opened.id ?? edit?.id ?? entries[0]!.id;
              const picked = move.moving === f.id;
              const steer = picked ? (move.dragging ? "Moving" : "Tap its new place") : undefined;
              const busy = changeable && f.busy ? BUSY_WORDS[f.busy] : undefined;
              const state =
                busy ??
                steer ??
                (mine ? (mine.busy ? EDIT_WORDS[mine.busy] : "Editing") : undefined);
              const remove =
                p.onDelete && !isLost ? (
                  <IconButton
                    icon="trash"
                    name={`Delete ${of}: ${labelOf(f)}`}
                    busy={f.busy !== undefined}
                    onClick={() => p.onDelete?.(f.id)}
                  />
                ) : null;
              return (
                <li
                  key={f.id}
                  className="bk-pending-row"
                  data-pending-row=""
                  {...(f.busy === "sending" || isLost ? {} : { [PLACE]: f.id })}
                  data-picked={picked ? "" : undefined}
                  data-busy={busy ? f.busy : undefined}
                  data-editing={mine ? "" : undefined}
                  data-autofocus={f.id === start && !mine ? "" : undefined}
                  // The field and its controls are the row's stops meanwhile.
                  tabIndex={mine ? -1 : 0}
                  onFocus={() => {
                    focused.current = { id: f.id, index: i };
                  }}
                  onClick={(e) => move.onRowClick(e, f.id)}
                >
                  {move.enabled && !mine ? (
                    <button
                      type="button"
                      className="bk-pending-handle"
                      data-pending-handle=""
                      aria-label={`Move ${of}: ${labelOf(f)}`}
                      title="Drag, or tap to pick up"
                      aria-pressed={picked}
                      aria-disabled={move.canMove(f.id) ? undefined : true}
                      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                      {...move.handleProps(f.id)}
                    >
                      <Icon icon="reorder" size={16} />
                    </button>
                  ) : null}
                  <span className="bk-pending-words">
                    <span className="bk-pending-count">
                      {isLost
                        ? "Unsaved edit"
                        : [
                            `${at} of ${total}`,
                            state ?? (held ? "Waiting for an edit" : ""),
                            held ? `sends in ${clock(held.seconds)}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                    </span>
                    {mine ? null : <span className="bk-pending-full">{f.text}</span>}
                  </span>
                  {mine ? (
                    <FollowUpEditor
                      edit={mine}
                      of={of}
                      autoFocus={f.id === start}
                      onChange={p.onEditChange}
                      onSave={p.onEditSave}
                      onCancel={p.onEditCancel}
                      onMove={moveEdit}
                    >
                      {remove}
                    </FollowUpEditor>
                  ) : (
                    <>
                      {p.onEdit && f.editable ? (
                        <IconButton
                          icon="edit"
                          name={`Edit ${of}: ${labelOf(f)}`}
                          // Another edit has text that is saved nowhere: that comes first.
                          busy={f.busy !== undefined || unsaved || edit?.busy === "saving"}
                          onClick={() => p.onEdit?.(f.id)}
                        />
                      ) : null}
                      {remove}
                    </>
                  )}
                </li>
              );
            })}
          </ol>
        </SheetDialog>
      ) : null}
    </>
  );
}

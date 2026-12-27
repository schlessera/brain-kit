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
import { useStripFocus, useStripSheet } from "../internal/strip-sheet.js";
import { SheetDialog } from "../internal/sheet-dialog.js";
import { InlineToast } from "../conversation/InlineToast.js";
import { Icon } from "../primitives/Icon.js";
import { IconButton } from "../primitives/IconButton.js";
import { ListRow } from "../rows/ListRow.js";
import { accent, color } from "../var-tokens.js";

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
   * What is still under way for it, so it cannot be deleted right now:
   * `sending` until the host has it, `deleting` until the host answers.
   */
  busy?: "sending" | "deleting";
}

export interface PendingFollowUpsProps {
  /** In send order, oldest first; none draws no pill at all. */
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
  /** Why the last deletion was refused, shown above the open list. */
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

const labelOf = (f: PendingFollowUp) => f.label?.trim() || followUpLabel(f.text);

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
 * - **One or two** draw one 44px pill each, 6px apart, oldest on top: 44 or
 *   94px. Each prints its label and `pending`, neutral, with the `◷` icon:
 *   waiting is not a problem, so it is neither amber nor red.
 * - **Three or more** draw the oldest pill and a `+3 pending` summary that
 *   opens the `Pending follow-ups` sheet: every queued message in full, in
 *   send order, numbered `1 of 4`, read-only.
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
 * **A pill's full text** is a popover above it, at most 280px wide and never
 * wider than its half, selectable, `ink` on `raised`. With a pointer it opens
 * on hover or keyboard focus and closes on leave or blur; on touch a tap opens
 * it, and another tap, a tap outside or Esc closes it; Enter or Space toggles
 * it. With `onDelete`, a tap, a click, Enter and Space open the sheet instead,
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
  const total = p.followUps.length;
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

  const mode =
    total === 0 ? "none" : p.keyboardOpen ? "keyboard" : total <= 2 ? "pills" : "overflow";
  const itemCount = mode === "none" ? 0 : mode === "keyboard" ? 1 : mode === "pills" ? total : 2;
  const roving = useRoving(
    Array.from({ length: itemCount }, () => true),
    0,
  );

  // The last follow-up left while the sheet was open: close as a dismissal.
  const empty = total === 0;
  useEffect(() => {
    if (empty && sheet) close();
  }, [empty, sheet, close]);

  // A row that leaves takes its focus with it. This runs before the sheet
  // re-seats lost focus on its first row.
  const list = useRef<HTMLOListElement>(null);
  const focused = useRef<{ id: string; index: number } | null>(null);
  const ids = p.followUps.map((f) => f.id).join("\n");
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

  // A revealed follow-up that leaves takes its popover with it.
  const shownIds = (mode === "pills" ? p.followUps : p.followUps.slice(0, 1)).map((f) => f.id);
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
  }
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
        aria-label={`${total} pending ${total === 1 ? "follow-up" : "follow-ups"}. Open list.`}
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
          <span className="bk-pill-title">{total} pending</span>
        </span>
        <Icon icon="next" size={14} color={color.inkMute} />
      </button>,
    ];
  } else {
    const shown = mode === "pills" ? p.followUps : p.followUps.slice(0, 1);
    items = shown.map((f, i) => {
      const label = labelOf(f);
      const textId = `${base}-text-${i}`;
      const open = reveal?.id === f.id;
      const activate = () => {
        const via = pointer.current;
        pointer.current = null;
        if (p.onDelete) {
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
            icon="later"
            iconTone="neutral"
            title={label}
            value="pending"
            valueTone="neutral"
            name={`Pending follow-up ${i + 1} of ${total}: ${label}. Not yet received by the agent.${p.onDelete ? " Open list." : ""}`}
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
      const rest = total - 1;
      items.push(
        <button
          key="summary"
          type="button"
          className="bk-row bk-pill"
          data-pending-summary="overflow"
          aria-haspopup="dialog"
          aria-expanded={sheet !== null}
          aria-label={`${rest} pending follow-ups. Open list.`}
          tabIndex={roving.tabIndexFor(1)}
          onFocus={() => roving.onItemFocus(1)}
          onClick={(e) => openFrom(e.currentTarget)}
          style={{ "--hv-bg": color.raised } as CSSProperties}
        >
          <span className="bk-pill-text">
            <span className="bk-pill-title">+{rest} pending</span>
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
          subtitle="Not yet received by the agent."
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
          <ol ref={list} className="bk-pending-list" aria-label="Pending follow-ups, in send order">
            {p.followUps.map((f, i) => (
              <li
                key={f.id}
                className="bk-pending-row"
                data-pending-row=""
                data-busy={p.onDelete ? f.busy : undefined}
                data-autofocus={
                  f.id === opened.id || (opened.id === null && i === 0) ? "" : undefined
                }
                tabIndex={0}
                onFocus={() => {
                  focused.current = { id: f.id, index: i };
                }}
              >
                <span className="bk-pending-words">
                  <span className="bk-pending-count">
                    {i + 1} of {total}
                    {p.onDelete && f.busy ? ` · ${BUSY_WORDS[f.busy]}` : ""}
                  </span>
                  <span className="bk-pending-full">{f.text}</span>
                </span>
                {p.onDelete ? (
                  <IconButton
                    icon="trash"
                    name={`Delete pending follow-up ${i + 1} of ${total}: ${labelOf(f)}`}
                    busy={f.busy !== undefined}
                    onClick={() => p.onDelete?.(f.id)}
                  />
                ) : null}
              </li>
            ))}
          </ol>
        </SheetDialog>
      ) : null}
    </>
  );
}

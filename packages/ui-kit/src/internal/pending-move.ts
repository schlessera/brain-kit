import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent, RefObject } from "react";

import { moveRankItem, useRankDrag } from "./rank-drag.js";

/**
 * Where a follow-up goes (#6569), named by what it runs before and never by a
 * number: the list may have changed by the time it is read.
 */
export type PendingFollowUpPlace = "first" | "last" | { before: string };

/** A follow-up the agent can still be given in another order. */
interface Movable {
  id: string;
  label: string;
  /** It stays where it is, and others move around it. */
  fixed: boolean;
  /** The number its row has in the list, which can also hold rows that are not here. */
  place: number;
}

interface Move {
  id: string;
  /** Where it is shown meanwhile; its own place until the reader names another. */
  to?: PendingFollowUpPlace;
  /** At the pointer. Otherwise it waits for the tap or the keys that place it. */
  drag: boolean;
  /** The press on its handle found it picked up already. */
  again?: boolean;
  /** The opening of the list it began in. A list that closes ends it. */
  opening: object;
}

interface PendingMoveOptions {
  list: RefObject<HTMLElement | null>;
  /** What can move or be moved around, in the caller's order. */
  rows: readonly Movable[];
  /** All that are listed, with those that cannot move yet. */
  total: number;
  /** One object for each time the list is open, null while it is not. */
  opening: object | null;
  onMove: ((id: string, to: PendingFollowUpPlace) => void) | undefined;
}

/** `ids` with one of them at a place. A place that has left changes nothing. */
function placed(ids: readonly string[], id: string, to: PendingFollowUpPlace): readonly string[] {
  const rest = ids.filter((other) => other !== id);
  const at = to === "first" ? 0 : to === "last" ? rest.length : rest.indexOf(to.before);
  return at === -1 ? ids : moveRankItem(ids, id, at);
}

/** The attribute of the rows that can move or be moved around. */
export const PLACE = "data-pending-place";
const HANDLE = "[data-pending-handle]";

/**
 * Reordering the open list (#6569): a row is dragged by its handle, or picked
 * up at it with a tap or a key and placed with a tap or the arrows. Until then
 * the order is only shown; the caller hears of it once, as `onMove`.
 */
export function usePendingMove(p: PendingMoveOptions) {
  // The last pointer event places the row and drops it before anything renders.
  const latest = useRef<Move | null>(null);
  const [move, setMove] = useState<Move | null>(null);
  const [said, setSaid] = useState<{ words: string; count: number; opening: object } | null>(null);
  /** The press under way, or just over, was on a handle: its click is no tap on a row. */
  const pressed = useRef(false);

  const ids = p.rows.map((row) => row.id);
  const enabled = p.onMove !== undefined && p.total > 1;
  const canMove = (id: string) =>
    enabled && ids.length > 1 && p.rows.some((row) => row.id === id && !row.fixed);
  const live = (m: Move | null) => (m && m.opening === p.opening && canMove(m.id) ? m : null);
  const orderOf = (m: Move | null) => (m?.to ? placed(ids, m.id, m.to) : ids);
  const active = live(move);
  // Over for good: a row that comes later must not take up a move that ended.
  if (move && !active) setMove(null);
  useLayoutEffect(() => {
    if (!move) latest.current = null;
  });
  const order = orderOf(active);
  const shown = order.join("\n");
  /** A key put the row with the focus somewhere else, maybe out of sight. */
  const keyed = useRef(false);
  const { list } = p;
  useLayoutEffect(() => {
    if (!keyed.current) return;
    keyed.current = false;
    list.current
      ?.querySelector(`[${PLACE}]:focus-within ${HANDLE}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [shown, list]);

  const drag = useRankDrag({
    root: p.list,
    list: p.list,
    row: PLACE,
    order: shown,
    onPlace: show,
    onDrop: (travelled) => {
      const m = live(latest.current);
      if (!m) return;
      if (travelled || m.again) drop();
      else change({ ...m, drag: false });
    },
    onCancel: cancel,
  });
  const dragging = active?.drag === true;
  const { stop } = drag;
  const held = useRef(stop);
  useEffect(() => {
    held.current = stop;
  });
  // The row left, or the list closed, under the pointer.
  useEffect(() => {
    if (!dragging) held.current();
  }, [dragging]);

  function change(next: Move | null) {
    latest.current = next;
    setMove(next);
  }
  function say(words: string) {
    const { opening } = p;
    if (opening) setSaid((was) => ({ words, count: (was?.count ?? 0) + 1, opening }));
  }
  function focusHandle(id: string) {
    p.list.current
      ?.querySelector<HTMLElement>(`[${PLACE}="${CSS.escape(id)}"] ${HANDLE}`)
      ?.focus({ preventScroll: true });
  }
  const label = (id: string) => p.rows.find((row) => row.id === id)?.label ?? "";
  const spot = (index: number) => `${p.rows[index]?.place} of ${p.total}`;
  const at = (id: string, among: readonly string[]) => spot(among.indexOf(id));

  /** Show the row at `index`. */
  function show(id: string, index: number) {
    const m = live(latest.current);
    if (m?.id !== id) return;
    const rest = orderOf(m).filter((other) => other !== id);
    const next = rest[index];
    change({ ...m, to: index <= 0 ? "first" : next === undefined ? "last" : { before: next } });
  }

  function pickUp(id: string) {
    if (!p.opening || !canMove(id)) return;
    change({ id, drag: false, opening: p.opening });
    say(
      `${label(id)} picked up, position ${at(id, ids)}. Tap its new place, or use the arrow keys and Enter.`,
    );
    focusHandle(id);
  }

  function drop() {
    const m = live(latest.current);
    if (!m) return;
    drag.stop();
    const shown = orderOf(m);
    change(null);
    if (m.to && shown.indexOf(m.id) !== ids.indexOf(m.id)) {
      say(`${label(m.id)} moved to ${at(m.id, shown)}.`);
      p.onMove?.(m.id, m.to);
    } else say(`${label(m.id)} stays at ${at(m.id, ids)}.`);
    focusHandle(m.id);
  }

  function cancel() {
    const m = live(latest.current);
    drag.stop();
    change(null);
    if (!m) return;
    say(`Move cancelled. ${label(m.id)} stays at ${at(m.id, ids)}.`);
    focusHandle(m.id);
  }

  /** For the list. Its keys are those of the row that has the focus, or of the one picked up. */
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    const from = event.target as HTMLElement;
    if (event.metaKey || event.ctrlKey || from.closest("[data-pending-edit]")) return;
    const m = live(latest.current);
    if (event.key === "Escape") {
      if (!m) return;
      event.preventDefault();
      event.stopPropagation();
      keyed.current = orderOf(m).indexOf(m.id) !== ids.indexOf(m.id);
      cancel();
      return;
    }
    const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (m) {
      const index = orderOf(m).indexOf(m.id);
      const to =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? ids.length - 1
            : Math.max(0, Math.min(index + step, ids.length - 1));
      if (m.drag || (!step && event.key !== "Home" && event.key !== "End")) return;
      event.preventDefault();
      if (to === index) return;
      keyed.current = true;
      show(m.id, to);
      say(`Position ${spot(to)}.`);
      return;
    }
    const id = from.closest(`[${PLACE}]`)?.getAttribute(PLACE);
    if (!event.altKey || !step || !id || !p.opening || !canMove(id)) return;
    event.preventDefault();
    const index = ids.indexOf(id) + step;
    if (index < 0 || index >= ids.length) return;
    keyed.current = true;
    change({ id, drag: false, opening: p.opening });
    show(id, index);
    const { to } = latest.current!;
    change(null);
    say(`${label(id)} moved to ${spot(index)}.`);
    p.onMove?.(id, to!);
  }

  return {
    /** The rows can be reordered, now or once there are two that can. */
    enabled,
    canMove,
    /** The order to show: the caller's, with the row on its way at its new place. */
    order,
    /** The row on its way. */
    moving: active?.id,
    dragging,
    /** What happened to it, for a live region in the list. */
    said: said && said.opening === p.opening ? said : null,
    listProps: enabled
      ? {
          ...drag.handlers,
          onPointerDownCapture(event: PointerEvent) {
            pressed.current = false;
            drag.handlers.onPointerDownCapture(event);
          },
          onKeyDown,
        }
      : {},
    /** For a row's handle: a press drags it, a tap or a key picks it up and drops it. */
    handleProps: (id: string) => ({
      onPointerDown(event: PointerEvent<HTMLElement>) {
        pressed.current = true;
        if (!p.opening || !canMove(id) || !drag.start(event, id)) return;
        const m = live(latest.current);
        change(
          m?.id === id ? { ...m, drag: true, again: true } : { id, drag: true, opening: p.opening },
        );
        if (m?.id !== id)
          say(`${label(id)} picked up, position ${at(id, ids)}. Drag it, or tap its new place.`);
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        // A key held down would drop it again at once.
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      },
      onClick(event: MouseEvent<HTMLElement>) {
        event.stopPropagation();
        // The press has been answered; a key and an assistive tool send only this.
        if (pressed.current && event.detail !== 0) return;
        if (live(latest.current)?.id === id) drop();
        else pickUp(id);
      },
    }),
    /** For a row: a tap gives its place to the one picked up. On that one, it puts it back. */
    onRowClick(event: MouseEvent<HTMLElement>, id: string) {
      const m = live(latest.current);
      if (!m || m.drag || pressed.current) return;
      if ((event.target as HTMLElement).closest("[data-pending-edit]")) return;
      if (m.id === id) {
        cancel();
        return;
      }
      // One the host does not have yet, or no longer has, is no place to go.
      const to = orderOf(m).indexOf(id);
      if (to === -1) return;
      show(m.id, to);
      drop();
    },
  };
}

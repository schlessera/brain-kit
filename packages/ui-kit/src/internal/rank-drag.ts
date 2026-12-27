import { useEffect, useLayoutEffect, useRef } from "react";
import type { PointerEvent, RefObject } from "react";

/** `id` moved to `position`, which is clamped to the list. */
export function moveRankItem(order: readonly string[], id: string, position: number): string[] {
  const next = order.filter((item) => item !== id);
  next.splice(Math.max(0, Math.min(position, next.length)), 0, id);
  return next;
}

/** The nearest ancestor that scrolls: a drag near its edge scrolls it. */
function scrollerOf(root: HTMLElement): HTMLElement | null {
  for (let node = root.parentElement; node; node = node.parentElement) {
    if (
      /(auto|scroll)/.test(getComputedStyle(node).overflowY) &&
      node.scrollHeight > node.clientHeight
    )
      return node;
  }
  return null;
}

interface Drag {
  id: string;
  pointerId: number;
  capture: HTMLElement;
  startY: number;
  y: number;
  /** The pointer went far enough for this to be more than a tap. */
  travelled: boolean;
  offset: number;
  scroller: HTMLElement | null;
  overscroll: string;
  frame: number;
}

/** A finger that rests on a handle wanders this far. */
const TAP_PX = 8;

interface RankDragOptions {
  /** Holds the pointer. A drag scrolls as far as its edges. */
  root: RefObject<HTMLElement | null>;
  /** The positioned list of the rows. */
  list: RefObject<HTMLElement | null>;
  /** The attribute on each row that carries its id. */
  row: `data-${string}`;
  /** Changes whenever the rows are in another order. */
  order: unknown;
  /** The dragged row's place is now before what was the row at `index`, or after it when that is further down. */
  onPlace: (id: string, index: number) => void;
  /** Let go. A press that did not travel was a tap on the handle. */
  onDrop: (travelled: boolean) => void;
  onCancel: () => void;
}

const rowsOf = (p: RankDragOptions) => [
  ...(p.list.current?.querySelectorAll<HTMLElement>(`[${p.row}]`) ?? []),
];
const isRow = (p: RankDragOptions, id: string) => (node: HTMLElement) =>
  node.getAttribute(p.row) === id;

/** Holds the lifted row at the pointer, inside the list. */
function hold(current: Drag | null, p: RankDragOptions): void {
  const list = p.list.current;
  const node = current && rowsOf(p).find(isRow(p, current.id));
  if (!current || !list || !node) return;
  const y = Math.max(
    0,
    Math.min(
      current.y - list.getBoundingClientRect().top - current.offset,
      list.offsetHeight - node.offsetHeight,
    ),
  );
  node.style.transform = `translateY(${y - node.offsetTop}px)`;
}

/** Gives back what the drag held: the frame loop, the scroller, the row and the pointer. */
function release(current: Drag | null, p: RankDragOptions): void {
  if (!current) return;
  cancelAnimationFrame(current.frame);
  if (current.scroller) current.scroller.style.overscrollBehavior = current.overscroll;
  const node = rowsOf(p).find(isRow(p, current.id));
  if (node) node.style.transform = "";
  if (current.capture.hasPointerCapture(current.pointerId))
    current.capture.releasePointerCapture(current.pointerId);
}

/**
 * Dragging a row of a vertical list by its handle: the pointer held by the
 * list, the lifted row at the pointer, scrolling near the edges, and a place
 * that changes as the row crosses its neighbours' centres. The caller owns the
 * order; what a place means and what is announced are its as well.
 */
export function useRankDrag(p: RankDragOptions) {
  const drag = useRef<Drag | null>(null);
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  });
  // A reorder moved the rows under the lifted one: hold it at the pointer.
  useLayoutEffect(() => hold(drag.current, latest.current), [p.order]);

  /** Ends the drag without a word. */
  function stop() {
    const current = drag.current;
    drag.current = null;
    release(current, latest.current);
  }
  useEffect(
    () => () => {
      const current = drag.current;
      drag.current = null;
      release(current, latest.current);
    },
    [],
  );

  function update() {
    const current = drag.current;
    const list = latest.current.list.current;
    if (!current || !list) return;
    // A press names no place, also when the rows change under it.
    if (!current.travelled) {
      hold(current, latest.current);
      return;
    }
    const top = list.getBoundingClientRect().top;
    const nodes = rowsOf(latest.current);
    const from = nodes.findIndex(isRow(latest.current, current.id));
    if (from === -1) return;
    const center = current.y - current.offset + nodes[from]!.offsetHeight / 2;
    let to = from;
    const middle = (index: number) =>
      top + nodes[index]!.offsetTop + nodes[index]!.offsetHeight / 2;
    // Cross a neighbour's centre; after a swap its new centre is behind the
    // pointer. This keeps unequal-height rows from oscillating under a still finger.
    if (to > 0 && center < middle(to - 1)) {
      while (to > 0 && center < middle(to - 1)) to--;
    } else {
      while (to < nodes.length - 1 && center > middle(to + 1)) to++;
    }
    if (to !== from) latest.current.onPlace(current.id, to);
    hold(current, latest.current);
  }

  /** Lift `id`. False when the press is not one that drags. */
  function start(event: PointerEvent<HTMLElement>, id: string): boolean {
    const root = latest.current.root.current;
    const node = rowsOf(latest.current).find(isRow(latest.current, id));
    if (event.button !== 0 || event.isPrimary === false || !root || !node) return false;
    const scroller = scrollerOf(root);
    const current: Drag = {
      id,
      pointerId: event.pointerId,
      capture: root,
      startY: event.clientY,
      y: event.clientY,
      travelled: false,
      offset: event.clientY - node.getBoundingClientRect().top,
      scroller,
      overscroll: scroller?.style.overscrollBehavior ?? "",
      frame: 0,
    };
    drag.current = current;
    if (scroller) scroller.style.overscrollBehavior = "contain";
    root.setPointerCapture(event.pointerId);
    const tick = () => {
      if (drag.current !== current) return;
      if (scroller && current.travelled) {
        const bounds = scroller.getBoundingClientRect();
        const own = root.getBoundingClientRect();
        const up = current.y < bounds.top + 48 && own.top < bounds.top;
        const down = current.y > bounds.bottom - 48 && own.bottom > bounds.bottom;
        const delta = up
          ? -Math.min(12, Math.max(0, bounds.top + 48 - current.y) / 4)
          : down
            ? Math.min(12, Math.max(0, current.y - bounds.bottom + 48) / 4)
            : 0;
        const clamped =
          delta < 0
            ? Math.max(delta, own.top - bounds.top)
            : Math.min(delta, own.bottom - bounds.bottom);
        if (delta) scroller.scrollTop += clamped;
      }
      update();
      current.frame = requestAnimationFrame(tick);
    };
    current.frame = requestAnimationFrame(tick);
    return true;
  }

  const moveTo = (current: Drag, y: number) => {
    current.y = y;
    current.travelled ||= Math.abs(y - current.startY) >= TAP_PX;
  };
  return {
    start,
    stop,
    /** For the root. */
    handlers: {
      onPointerDownCapture(event: PointerEvent) {
        if (drag.current && event.pointerId !== drag.current.pointerId) latest.current.onCancel();
      },
      onPointerMove(event: PointerEvent) {
        if (drag.current?.pointerId === event.pointerId) moveTo(drag.current, event.clientY);
      },
      onPointerUp(event: PointerEvent) {
        const current = drag.current;
        if (current?.pointerId !== event.pointerId) return;
        moveTo(current, event.clientY);
        update();
        stop();
        latest.current.onDrop(current.travelled);
      },
      onPointerCancel(event: PointerEvent) {
        if (drag.current?.pointerId === event.pointerId) latest.current.onCancel();
      },
      onLostPointerCapture() {
        if (drag.current) latest.current.onCancel();
      },
    },
  };
}

/**
 * The viewer's picture (#6583, design on #6580 §2): the whole photo from the
 * top of the stage. At rest a sideways swipe changes the photo. A double tap,
 * a pinch or the wheel zooms about its point, as in the image viewer, and a
 * drag then moves the picture. Only the photos beside the shown one are
 * mounted with it, so a swipe has a picture to bring in.
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

const MAX_ZOOM = 8;
/** The double tap's zoom. */
const TAP_ZOOM = 2;
/** A shorter sideways drag springs back. */
const SWIPE_PX = 48;

interface Point {
  x: number;
  y: number;
}
interface View extends Point {
  zoom: number;
}
const REST: View = { zoom: 1, x: 0, y: 0 };
const AT_REST = { view: REST, pull: 0 };

/** Keeps a zoomed picture over the stage: centred while it fits, never past its own edge. */
function bounded(view: View, stage: Element, img: HTMLImageElement | null): View {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, view.zoom));
  if (zoom === 1 || !img?.naturalWidth || !img.naturalHeight) return REST;
  const { clientWidth: across, clientHeight: down } = stage;
  const fit = Math.min(across / img.naturalWidth, down / img.naturalHeight);
  const width = img.naturalWidth * fit * zoom;
  const height = img.naturalHeight * fit * zoom;
  // The picture is centred in its box, so its edge lies this far inside it.
  const inset = (across * zoom - width) / 2;
  const left =
    width <= across ? (across - width) / 2 : Math.min(0, Math.max(across - width, view.x + inset));
  const top = height <= down ? 0 : Math.min(0, Math.max(down - height, view.y));
  return { zoom, x: left - inset, y: top };
}

/** `start` at another zoom, with the picture point under `anchor` moved to `to`. */
function zoomed(start: View, zoom: number, anchor: Point, to: Point): View {
  const next = Math.min(MAX_ZOOM, Math.max(1, zoom));
  const ratio = next / start.zoom;
  return {
    zoom: next,
    x: to.x - (anchor.x - start.x) * ratio,
    y: to.y - (anchor.y - start.y) * ratio,
  };
}

/** The caller's own controls inside the stage keep their pointer. */
const onControl = (target: EventTarget) =>
  (target as Element).closest("button, [role=button]") !== null;

/** Its picture did not load, so there is none to draw until the caller asks for it again. */
export const notShown = (photo: { missing?: boolean; failed?: boolean }): boolean =>
  Boolean(photo.missing || photo.failed);

export function PhotoStage(p: {
  photos: readonly { number: number; src: string; missing?: boolean; failed?: boolean }[];
  index: number;
  onSelect: (number: number) => void;
  onLoadError?: (number: number) => void;
  /** Drawn in place of a shown photo that is missing or failed. */
  missing: ReactNode;
}) {
  const { photos, index } = p;
  const number = photos[index]!.number;
  const stage = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  // The gestures read the newest view between renders.
  const current = useRef(REST);
  const [moved, setMoved] = useState({ of: number, ...AT_REST });
  // A photo starts whole every time it is shown, so the view of the one before
  // is dropped here and not kept for when the owner comes back to it.
  if (moved.of !== number) setMoved({ of: number, ...AT_REST });
  const { view, pull } = moved;
  const pointers = useRef(new Map<number, Point>());
  /** Where the present one-finger or two-finger gesture started. */
  const from = useRef<{ at: Point; spread: number; view: View } | null>(null);

  /** Draws the picture at `next`, or pulled aside while it is whole. */
  const show = useCallback(
    (next: View, aside = 0) => {
      current.current = stage.current ? bounded(next, stage.current, picture.current) : REST;
      setMoved({ of: number, view: current.current, pull: aside });
    },
    [number],
  );
  const local = (e: { clientX: number; clientY: number }): Point => {
    const box = stage.current!.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };

  useLayoutEffect(() => {
    current.current = REST;
    // The fingers that are still down belong to the photo before: forgotten,
    // they do nothing until they come down again.
    pointers.current.clear();
  }, [number]);

  // In the commit that shows the photo: a listener that is changed after it
  // could still zoom for the photo before.
  useLayoutEffect(() => {
    const el = stage.current!;
    // React's own wheel listener is passive and could not stop the browser
    // from zooming the page on a trackpad pinch.
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const zoom = current.current.zoom * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
      const at = local(e);
      show(zoomed(current.current, zoom, at, at));
    };
    const resize = () => show(REST);
    el.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("resize", resize);
    return () => {
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("resize", resize);
    };
  }, [show]);

  /** The gesture of the fingers that are down now, from where they are now. */
  const begin = () => {
    const [a, b] = [...pointers.current.values()];
    from.current = a
      ? {
          at: b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : a,
          spread: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
          view: current.current,
        }
      : null;
  };
  /** How far a one-finger drag pulls the photo aside; 0 for any other gesture. */
  const aside = (at: Point): number => {
    const start = from.current;
    if (!start || start.view.zoom > 1 || pointers.current.size > 1) return 0;
    const x = at.x - start.at.x;
    return Math.abs(x) > Math.abs(at.y - start.at.y) ? x : 0;
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || onControl(e.target)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, local(e));
    show(current.current);
    begin();
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const start = from.current;
    if (!start || !pointers.current.has(e.pointerId)) return;
    const at = local(e);
    pointers.current.set(e.pointerId, at);
    const [a, b] = [...pointers.current.values()];
    if (b) {
      if (!start.spread) return;
      const zoom = (start.view.zoom * Math.hypot(a!.x - b.x, a!.y - b.y)) / start.spread;
      show(zoomed(start.view, zoom, start.at, { x: (a!.x + b.x) / 2, y: (a!.y + b.y) / 2 }));
    } else if (start.view.zoom > 1)
      show({
        ...start.view,
        x: start.view.x + at.x - start.at.x,
        y: start.view.y + at.y - start.at.y,
      });
    else show(REST, aside(at));
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    const swiped = e.type === "pointerup" ? aside(local(e)) : 0;
    pointers.current.delete(e.pointerId);
    begin();
    show(current.current);
    const next = Math.abs(swiped) < SWIPE_PX ? undefined : photos[index + (swiped < 0 ? 1 : -1)];
    if (next) p.onSelect(next.number);
  };
  const doubleClick = (e: MouseEvent) => {
    if (onControl(e.target)) return;
    const at = local(e);
    show(current.current.zoom > 1 ? REST : zoomed(REST, TAP_ZOOM, at, at));
  };

  return (
    <div
      ref={stage}
      className="bk-photo-stage"
      data-zoomed={view.zoom > 1 ? "" : undefined}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onDoubleClick={doubleClick}
    >
      {[-1, 0, 1].map((side) => {
        const photo = photos[index + side];
        // A suspended review keeps its place and zoom without mounting an image.
        if (!photo || (!photo.src && !notShown(photo))) return null;
        const shown = side === 0;
        return (
          <div
            key={photo.number}
            className="bk-photo-slot"
            inert={!shown}
            style={{ transform: `translateX(calc(${side * 100}% + ${pull}px))` }}
          >
            {notShown(photo) ? (
              shown && p.missing
            ) : (
              <img
                ref={shown ? picture : undefined}
                src={photo.src}
                alt={`Photo ${photo.number}`}
                draggable={false}
                onError={() => p.onLoadError?.(photo.number)}
                style={
                  shown
                    ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }
                    : undefined
                }
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

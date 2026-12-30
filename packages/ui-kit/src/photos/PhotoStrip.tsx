/**
 * The numbered strip under the picture (#6583, design on #6580 §2 and §8):
 * one tab stop, arrow keys, Home and End. A set can hold hundreds of photos,
 * so only the thumbnails in and near the visible part are mounted, plus the
 * selected one, which is the tab stop.
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

import { useShortLandscape } from "../internal/use-short-landscape.js";
import { Icon } from "../primitives/Icon.js";
import { failureOf, photoState, type PhotoState } from "./photo-set.js";
import { notShown } from "./PhotoStage.js";

/** A thumbnail and the gap after it, as `components.css` draws them. */
const THUMB = 52;
const PITCH = 58;
/** Thumbnails per line in the landscape column. */
const COLUMNS = 3;
/** Lines mounted before and after the visible ones. */
const NEAR = 2;

interface PhotoStripPhoto {
  number: number;
  thumb: string;
  state?: PhotoState;
  missing?: boolean;
  failed?: boolean;
}

const STEPS: Record<string, number> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

/**
 * One thumbnail: a picture with its number, and a radio of the strip. A mark
 * stands in for a picture that did not load. The picture is asked for again
 * when the thumbnail is mounted again, when its address changes or comes back,
 * or when its photo is no longer lost. A suspended review has no address: it
 * keeps the numbers and asks for nothing.
 */
function Thumb(p: {
  photo: PhotoStripPhoto;
  at: number;
  of: number;
  selected: boolean;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  place: { top: number; left: number };
  onSelect: (number: number) => void;
}) {
  const { photo, selected, buttonRef } = p;
  /** The address that did not load. A new one gets its own try. */
  const [broken, setBroken] = useState<string | null>(null);
  const lost = notShown(photo);
  if (broken !== null && (lost || broken !== photo.thumb)) setBroken(null);
  const noPicture = lost || broken === photo.thumb;
  const failed = failureOf(photo.state);
  return (
    // raw-button: kit — A thumbnail is a picture with its number, and a radio of the strip.
    <button
      ref={buttonRef}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-posinset={p.at}
      aria-setsize={p.of}
      aria-label={`Photo ${photo.number}${failed ? `, ${photoState(failed).text}` : ""}`}
      aria-description={noPicture ? "Picture not loaded" : undefined}
      tabIndex={selected ? 0 : -1}
      className="bk-photo-thumb"
      style={p.place}
      onClick={() => p.onSelect(photo.number)}
    >
      {noPicture ? (
        <span className="bk-photo-lost">
          <Icon icon="camera-off" size={20} />
        </span>
      ) : photo.thumb ? (
        <img src={photo.thumb} alt="" draggable={false} onError={() => setBroken(photo.thumb)} />
      ) : null}
      <span className="bk-photo-number">{photo.number}</span>
      {failed ? (
        <span className="bk-photo-failed">
          <Icon icon="attention" size={12} />
        </span>
      ) : null}
    </button>
  );
}

export function PhotoStrip(p: {
  photos: readonly PhotoStripPhoto[];
  index: number;
  onSelect: (number: number) => void;
  selectedRef: RefObject<HTMLButtonElement | null>;
}) {
  const { photos, index, selectedRef } = p;
  const column = useShortLandscape();
  const perLine = column ? COLUMNS : 1;
  const scroller = useRef<HTMLDivElement>(null);
  /** A key selected another thumbnail: it takes focus once it is mounted. */
  const takeFocus = useRef(false);
  const [visible, setVisible] = useState({ from: index - 8, to: index + 8 });

  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const start = column ? el.scrollTop : el.scrollLeft;
    const size = column ? el.clientHeight : el.clientWidth;
    const from = (Math.floor(start / PITCH) - NEAR) * perLine;
    const to = (Math.ceil((start + size) / PITCH) + NEAR) * perLine;
    setVisible((v) => (v.from === from && v.to === to ? v : { from, to }));
  }, [column, perLine]);

  const centre = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const at = Math.floor(index / perLine) * PITCH + THUMB / 2;
    if (column) el.scrollTop = at - el.clientHeight / 2;
    else el.scrollLeft = at - el.clientWidth / 2;
    measure();
  }, [index, column, perLine, measure]);

  useLayoutEffect(() => {
    centre();
    // Focus that is in the strip follows the selection, also on a swipe.
    if (takeFocus.current || scroller.current?.contains(document.activeElement))
      selectedRef.current?.focus({ preventScroll: true });
    takeFocus.current = false;
  }, [centre, photos.length, selectedRef]);

  // The dialog has no size yet in the effect above when it opens, and another
  // size when the phone is turned.
  useLayoutEffect(() => {
    const sizes = new ResizeObserver(centre);
    sizes.observe(scroller.current!);
    return () => sizes.disconnect();
  }, [centre]);

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = STEPS[event.key];
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? photos.length - 1
          : step
            ? (index + step + photos.length) % photos.length
            : undefined;
    if (next === undefined) return;
    event.preventDefault();
    if (next === index) return;
    takeFocus.current = true;
    p.onSelect(photos[next]!.number);
  }

  const lines = Math.ceil(photos.length / perLine);
  const length = lines * PITCH - (PITCH - THUMB);
  return (
    <div
      ref={scroller}
      className="bk-photo-strip"
      role="radiogroup"
      aria-label="Photos"
      onScroll={measure}
      onKeyDown={keys}
    >
      <div
        className="bk-photo-strip-track"
        role="presentation"
        style={column ? { height: length } : { width: length }}
      >
        {photos.map((photo, i) => {
          const selected = i === index;
          if (!selected && (i < visible.from || i >= visible.to)) return null;
          const line = Math.floor(i / perLine) * PITCH;
          return (
            <Thumb
              key={photo.number}
              photo={photo}
              at={i + 1}
              of={photos.length}
              selected={selected}
              buttonRef={selected ? selectedRef : undefined}
              place={column ? { top: line, left: (i % perLine) * PITCH } : { top: 0, left: line }}
              onSelect={p.onSelect}
            />
          );
        })}
      </div>
    </div>
  );
}

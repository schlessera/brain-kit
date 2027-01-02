import { useLayoutEffect, useRef } from "react";

const RESOURCE_RE =
  /^(BUTTON|INPUT|SELECT|TEXTAREA|A|IMG|IMAGE|VIDEO|AUDIO|IFRAME|OBJECT|EMBED|SCRIPT|STYLE|LINK)$/i;
const STRIP_ATTR_RE =
  /^(id|name|role|tabindex|title|autofocus|contenteditable|href|src|srcset|on.*|aria-.*)$/i;

/** One compositor sweep for the owning frame (#1126).
 *
 * Snapshot the committed loading layout, not a second React tree: the seeds,
 * wrapping and baselines are identical, and supplied children are never mounted
 * three more times. Only ghost glyphs paint in the inert copies. Controls and
 * resource elements become empty boxes, so copies have no actions or requests.
 * The snapshots stay put through the 600ms handoff and disappear with the band.
 * Callers whose root swaps element type on `loading -> ready` (for example a
 * `div` loading shell becoming a native `<button>`) keep the committed layout
 * in their own ref and wire `onSnapshot` / `readSnapshot` so the remounted
 * arriving band restores it without mutating props.
 */
export function GhostBand(p: {
  loading: boolean;
  arriving?: boolean;
  animate?: boolean;
  onSnapshot?: (layout: HTMLElement | null) => void;
  readSnapshot?: () => HTMLElement | null;
}) {
  const track = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!p.loading && !p.arriving) {
      p.onSnapshot?.(null);
      return;
    }
    if (!track.current) return;
    if (!p.loading) {
      const saved = p.readSnapshot?.();
      if (!saved) return;
      const targets = track.current.querySelectorAll(".bk-ghost-copy");
      if (targets.length === 0 || targets[0]!.childNodes.length > 0) return;
      for (const target of targets) {
        target.replaceChildren(saved.cloneNode(true));
      }
      return;
    }
    const frame = track.current.parentElement!.parentElement!;
    let scale: number | null = null;
    const getScale = () => {
      if (scale === null) {
        scale = frame.offsetWidth ? frame.getBoundingClientRect().width / frame.offsetWidth : 1;
      }
      return scale;
    };
    const snapshot = (source: Element): Element | null => {
      if (source.classList.contains("bk-ghost-viewport")) return null;
      // Inertness does not suppress custom-element constructors. Never clone
      // those nodes (including customized built-ins), or SVG resource tags.
      if (
        RESOURCE_RE.test(source.tagName) ||
        source.localName.includes("-") ||
        source.hasAttribute("is")
      ) {
        const box = frame.ownerDocument.createElement("span");
        const rect = source.getBoundingClientRect();
        const s = getScale();
        box.style.cssText = `display:inline-block;width:${rect.width / s}px;height:${rect.height / s}px;flex:none;visibility:hidden`;
        return box;
      }
      const copy = source.cloneNode(false) as HTMLElement;
      for (const a of [...copy.attributes]) {
        if (STRIP_ATTR_RE.test(a.name)) copy.removeAttribute(a.name);
      }
      if (copy.classList.contains("bk-ghost")) {
        copy.classList.replace("bk-ghost", "bk-ghost-copy-glyph");
        const blur = (source as HTMLElement).style?.filter.match(/blur\(([\d.]+)px\)/)?.[1];
        copy.style.filter = `blur(${Number(blur ?? 0) + 1.2}px)`;
      }
      for (const child of source.childNodes) {
        if (child.nodeType === 1) {
          const next = snapshot(child as Element);
          if (next) copy.appendChild(next);
        } else if (child.nodeType === 3) copy.appendChild(child.cloneNode());
      }
      return copy;
    };
    const layout = snapshot(frame)! as HTMLElement;
    // The frame clone keeps its border/padding box and flex/grid layout. Its
    // background, furniture and non-ghost text are hidden by the copy cascade.
    // Absolute positioning uses the frame’s padding box; do not count its
    // border a second time inside the copies. The content box stays identical.
    layout.style.border = "none";
    layout.style.width = "100%";
    layout.style.margin = "0";
    p.onSnapshot?.(layout.cloneNode(true) as HTMLElement);
    const targets = track.current.querySelectorAll(".bk-ghost-copy");
    for (let i = 0; i < targets.length; i++) {
      targets[i]!.replaceChildren(i === targets.length - 1 ? layout : layout.cloneNode(true));
    }
  });
  if (!p.loading && !p.arriving) return null;
  return (
    <div className="bk-ghost-viewport" aria-hidden="true" inert>
      <div
        ref={track}
        className={`bk-ghost-track${p.arriving ? " bk-ghost-out" : ""}`}
        aria-hidden="true"
        inert
        data-still={p.animate === false ? "" : undefined}
      >
        <div className="bk-ghost-band">
          {(["amber", "purple", "blue"] as const).map((hue) => (
            <div key={hue} className="bk-ghost-window" data-ghost-hue={hue}>
              <div className="bk-ghost-counter-band">
                <div className="bk-ghost-copy" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

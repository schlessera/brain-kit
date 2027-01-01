import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type AriaAttributes,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent,
  type Ref,
} from "react";

import { assignRef } from "../internal/assign-ref.js";
import { buildButtonLayout, renderButtonInner } from "../internal/button-visual.js";
import type { IconName } from "./Icon.js";
import type { ButtonTone } from "../types.js";

/**
 * Decision buttons. `effect` is the mono chip naming what the tap actually does
 * (enqueue / snooze / write_policy) — "the design system's rule is: no unnamed
 * effects."
 *
 * Interaction states are ported as designed: hover lifts the same surface one
 * step and never changes the tone, pressed is `translateY(1px)` plus a
 * brightness drop with no colour change, focus is a 2px ink ring at +2 offset,
 * and disabled is dimmed and inert. The rules themselves live in
 * `components.css`, because a pseudo-class cannot be expressed in a React
 * `style` object; the per-tone hover values reach them as `--hv-bg` / `--hv-bd`
 * / `--hv-fg` on this element's own inline style. Default rest paint also
 * travels as private `--hv-rest-*` values, read by the stylesheet rather than
 * applied inline, so hover can override it. Caller-owned paint stays inline and
 * wins in every state.
 *
 * **Native actionable button (#1474).** Renders a native `<button>` with
 * default `type="button"`, forwarded `ref` and preserved `buttonRef`, plus
 * explicit `type="submit"` and `type="reset"` form actions. Every `Button` must
 * represent an action — either an `onClick` handler or an explicit form action
 * (`type="submit"` or `type="reset"`). Purely decorative visuals do not use
 * `Button`; use noninteractive markup instead. Native `<button>` supplies
 * single Enter and Space activation with no custom keyboard handler.
 */
export type ButtonProps = {
  label?: string;
  tone?: ButtonTone;
  size?: "sm" | "md" | "lg";
  icon?: IconName;
  /** The mono chip naming the effect of the tap. */
  effect?: string;
  /** A second, quieter line under the label. */
  subtitle?: string;
  /** Dimmed and natively inert (`disabled`). The design pairs this with a mono
   * line saying *why*; that line is the caller's `subtitle`, not something this
   * can invent. Wins over `ariaDisabled` when both are set. */
  disabled?: boolean;
  /**
   * Announced as dimmed (`aria-disabled="true"`) but still focusable and still
   * tappable, and painted with no opacity. For a control whose tap must never
   * be a silent no-op: the caller's `onClick` explains what is missing
   * instead of doing nothing. `disabled` wins when both are set.
   */
  ariaDisabled?: boolean;
  /**
   * The accessible name, when the visible label alone does not say what the
   * tap acts on: a list of identical "Approve" buttons is a list of guesses
   * to a screen reader, so a decision bar names each one after its target.
   * Takes precedence over `aria-label` when both are supplied.
   */
  ariaLabel?: string;
  /** IDs of the caller's explanation, such as a disabled-action reason.
   * Takes precedence over `aria-describedby` when both are supplied. */
  ariaDescribedBy?: string;
  /** Full width. On by default. */
  block?: boolean;
  /** Centres the content even when `block`. */
  center?: boolean;
  /** Receives the native button element, for a caller that must move focus to it. */
  buttonRef?: Ref<HTMLButtonElement>;
  /**
   * Under a coarse pointer, extend the tap target to 44px past the paint
   * without changing the visible size (`.bk-hit`, #3252). Use it instead of a
   * `minHeight: 44` that inflates the box. The caller keeps a gap of at least
   * twice the reach to each interactive neighbour: 16px between `sm` Buttons,
   * 9px between `md` ones.
   */
  reach?: boolean;
  /** Read by the source's renderVals(), absent from its data-props. */
  radius?: number;
  /**
   * Merged onto this element's own root, last, so the caller wins.
   *
   * This is the seam wave 1 set aside for host positioning — "the component
   * gains a `style` prop merged onto its own root, never a wrapper" — and the
   * first thing it is needed for is sizing inside a flex row.
   *
   * `block` gives a Button `width: 100%` AND `flex: none`, so two of them in a
   * row each demand the whole row and neither yields. That was harmless under
   * the DC runtime, where the wrapper was the flex item and `width: 100%`
   * resolved against a shrink-to-fit box; dropping the wrapper made it live.
   * A row that wants an even split passes `{ flex: "1 1 0", width: "auto" }`;
   * a row that wants content-sized buttons passes `block={false}` and needs
   * nothing here.
   */
  style?: CSSProperties;
  id?: string;
  title?: string;
  tabIndex?: number;
  autoFocus?: boolean;
  /** Native form association and submission attributes. */
  form?: string;
  name?: string;
  value?: string;
  formAction?: string;
  formEncType?: string;
  formMethod?: string;
  formNoValidate?: boolean;
  formTarget?: string;
  /** Forwarded native ARIA attributes. `aria-disabled` is controlled solely by `ariaDisabled`/`disabled`. */
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  "aria-expanded"?: AriaAttributes["aria-expanded"];
  "aria-haspopup"?: AriaAttributes["aria-haspopup"];
  "aria-controls"?: string;
  "aria-pressed"?: AriaAttributes["aria-pressed"];
  "aria-current"?: AriaAttributes["aria-current"];
  "aria-busy"?: AriaAttributes["aria-busy"];
  "aria-keyshortcuts"?: string;
  "aria-live"?: AriaAttributes["aria-live"];
  "aria-atomic"?: AriaAttributes["aria-atomic"];
  /** Forwarded `data-*` hooks (`data-bk-button` remains owned by Button). */
  [data: `data-${string}`]: string | undefined;
} & (
  | {
      /** Native button type. Defaults to `"button"`, which requires `onClick`. */
      type?: "button";
      /** Click action. Required unless `type` is `"submit"` or `"reset"`. */
      onClick: (event: MouseEvent<HTMLButtonElement>) => void;
    }
  | {
      /** Explicit native form action. Valid without `onClick`. */
      type: "submit" | "reset";
      /** Optional click action alongside the native form action. */
      onClick?: (event: MouseEvent<HTMLButtonElement>) => void;
    }
);

const focusLostToDocument = (doc: Document): boolean => {
  const active = doc.activeElement;
  return !active || active === doc.body || active === doc.documentElement;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { buttonRef, ...p },
  ref,
) {
  const type = p.type ?? "button";
  if (type !== "button" && type !== "submit" && type !== "reset") {
    throw new Error(
      `[brain-ui-kit] Button received invalid type "${String(type)}". Use "button", "submit", or "reset".`,
    );
  }
  if (p.onClick !== undefined && typeof p.onClick !== "function") {
    throw new Error("[brain-ui-kit] Button received a non-function onClick prop.");
  }
  if (type === "button" && typeof p.onClick !== "function") {
    throw new Error(
      '[brain-ui-kit] Button requires an `onClick` handler or an explicit form action (`type="submit"` or `type="reset"`). Use noninteractive markup for purely decorative labels.',
    );
  }

  const disabled = p.disabled === true;
  const ariaDisabled = !disabled && p.ariaDisabled === true;
  const layout = buildButtonLayout(p, true);

  const elRef = useRef<HTMLButtonElement | null>(null);
  const armedRef = useRef(false);
  const sawDisabledRef = useRef(disabled);
  const disarmFrameRef = useRef<number | null>(null);

  const cancelDisarmFrame = () => {
    if (disarmFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(disarmFrameRef.current);
      disarmFrameRef.current = null;
    }
  };

  useEffect(() => cancelDisarmFrame, []);

  const setRef = useCallback(
    (node: HTMLButtonElement | null) => {
      elRef.current = node;
      assignRef(ref, node);
      assignRef(buttonRef, node);
    },
    [ref, buttonRef],
  );

  // A focused native <button> drops focus to document.body when disabled.
  // Restore focus once the transient disabled hold clears only when this
  // button was pressed while focused, and only if neither the user nor parent
  // focus management (dialog, error field, etc.) moved focus elsewhere (#1474).
  useEffect(() => {
    const button = elRef.current;
    if (!button) return;
    const doc = button.ownerDocument;

    if (disabled) {
      cancelDisarmFrame();
      sawDisabledRef.current = true;
      if (!armedRef.current) return;
      if (!focusLostToDocument(doc) && doc.activeElement !== button) {
        armedRef.current = false;
        return;
      }
      const onFocusIn = (event: FocusEvent) => {
        if (event.target instanceof Node && event.target !== elRef.current) {
          armedRef.current = false;
        }
      };
      const onPointerDown = (event: PointerEvent) => {
        const current = elRef.current;
        if (
          event.target instanceof Node &&
          (!current || (event.target !== current && !current.contains(event.target)))
        ) {
          armedRef.current = false;
        }
      };
      doc.addEventListener("focusin", onFocusIn, true);
      doc.addEventListener("pointerdown", onPointerDown, true);
      return () => {
        doc.removeEventListener("focusin", onFocusIn, true);
        doc.removeEventListener("pointerdown", onPointerDown, true);
      };
    }

    const wasDisabled = sawDisabledRef.current;
    sawDisabledRef.current = false;
    const wasArmed = armedRef.current;
    armedRef.current = false;
    if (!wasDisabled || !wasArmed) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const current = elRef.current;
      if (!current || !current.isConnected || current.disabled) return;
      if (focusLostToDocument(current.ownerDocument)) {
        current.focus({ preventScroll: true });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [disabled]);

  const dataAttrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(p)) {
    if (key.startsWith("data-") && key !== "data-bk-button" && typeof value === "string") {
      dataAttrs[key] = value;
    }
  }

  const disarmIfNotDisabled = () => {
    disarmFrameRef.current = null;
    if (!elRef.current?.disabled) {
      armedRef.current = false;
    }
  };

  const handleClick = disabled
    ? undefined
    : (event: MouseEvent<HTMLButtonElement>) => {
        const current = elRef.current;
        if (current && current.ownerDocument.activeElement === current) {
          armedRef.current = true;
          cancelDisarmFrame();
          if (typeof requestAnimationFrame === "function") {
            disarmFrameRef.current = requestAnimationFrame(disarmIfNotDisabled);
          }
        }
        if (ariaDisabled && type !== "button") {
          event.preventDefault();
        }
        p.onClick?.(event);
      };

  const handleBlur = (event: ReactFocusEvent<HTMLButtonElement>) => {
    if (event.relatedTarget !== null || !elRef.current?.disabled) {
      armedRef.current = false;
    }
  };

  return (
    <button
      {...dataAttrs}
      ref={setRef}
      type={type}
      data-bk-button=""
      style={layout.box}
      className={p.reach ? "bk-control bk-hit" : "bk-control"}
      disabled={disabled || undefined}
      aria-disabled={ariaDisabled ? true : undefined}
      aria-label={p.ariaLabel ?? p["aria-label"]}
      aria-describedby={p.ariaDescribedBy ?? p["aria-describedby"]}
      aria-labelledby={p["aria-labelledby"]}
      aria-expanded={p["aria-expanded"]}
      aria-haspopup={p["aria-haspopup"]}
      aria-controls={p["aria-controls"]}
      aria-pressed={p["aria-pressed"]}
      aria-current={p["aria-current"]}
      aria-busy={p["aria-busy"]}
      aria-keyshortcuts={p["aria-keyshortcuts"]}
      aria-live={p["aria-live"]}
      aria-atomic={p["aria-atomic"]}
      id={p.id}
      title={p.title}
      tabIndex={disabled ? undefined : p.tabIndex}
      autoFocus={p.autoFocus}
      form={p.form}
      name={p.name}
      value={p.value}
      formAction={p.formAction}
      formEncType={p.formEncType}
      formMethod={p.formMethod}
      formNoValidate={p.formNoValidate}
      formTarget={p.formTarget}
      onBlur={handleBlur}
      onClick={handleClick}
    >
      {renderButtonInner(p, layout)}
    </button>
  );
});

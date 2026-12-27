import { useEffect, useRef } from "react";
import type { CSSProperties, ReactNode } from "react";

import { BottomSheet } from "../chrome/BottomSheet.js";
import { Overlay } from "../chrome/Overlay.js";
import { color } from "../var-tokens.js";

/** The Working and Pending follow-up sheet adapter; Overlay owns modality. */
interface SheetDialogProps {
  /** The dialog's accessible name and the sheet's title. */
  title: string;
  subtitle?: string;
  /** Matches the focus stops inside: rows that are activated or read. */
  stops: string;
  /**
   * Changes whenever the listed items do. A stop that leaves while focused
   * takes focus with it, and focus on `<body>` would escape the trap, so a
   * change re-seats focus inside. The dialog itself is the last resort.
   */
  itemsKey: string;
  theme?: string;
  onDismiss: () => void;
  /** `data-*` names that tests and styles address the two layers by. */
  scrimAttr: string;
  sheetAttr: string;
  className?: string;
  /** What a soft keyboard covers of the sheet's bottom, in px: its content stays above it. */
  lift?: number;
  children: ReactNode;
}

/**
 * The height the list may take. Above a soft keyboard it is what is left under
 * the sheet's own header, and never too little for a line and its controls.
 */
const room = (lift: number) =>
  lift > 0 ? `min(60vh, 520px, max(150px, calc(100dvh - ${lift}px - 104px)))` : "min(60vh, 520px)";

export function SheetDialog(p: SheetDialogProps) {
  const panel = useRef<HTMLDivElement>(null);
  const lift = p.lift ?? 0;
  const height = room(lift);
  useEffect(() => {
    const here = panel.current;
    if (!here || here.contains(document.activeElement)) return;
    (here.querySelector<HTMLElement>(p.stops) ?? here).focus();
  }, [p.itemsKey, p.stops]);
  return (
    <Overlay
      open
      variant="sheet"
      size="xl"
      label={p.title}
      theme={p.theme}
      data-bk-sheet-adapter="summary"
      {...{ [p.scrimAttr]: "", [p.sheetAttr]: "" }}
      // The summary owns return focus, including a composer's selection and
      // the fallback when a live update removes the summary that opened it.
      returnFocus={false}
      onClose={p.onDismiss}
    >
      <div
        ref={panel}
        className={p.className}
        style={
          {
            // For what in the list is sized by it (components.css).
            "--bk-sheet-room": height,
            ...(lift > 0 ? { paddingBottom: lift, background: color.surface } : {}),
          } as CSSProperties
        }
      >
        <BottomSheet title={p.title} subtitle={p.subtitle}>
          <div style={{ maxHeight: height, overflowY: "auto" }}>{p.children}</div>
        </BottomSheet>
      </div>
    </Overlay>
  );
}

import { useSessionDeletion } from "./chat-deletion.js";
import { useRef } from "react";
import { SlidePanel } from "../layout/slide-panel.js";
import { LimitedChip } from "../capability/limited-chip.js";
import { SessionList } from "./session-list.js";
import { useDestinationPress } from "../../hooks/use-destination-press.js";
import { focusFirst, scrollToStart } from "../../lib/destination-start.js";
import { useSessionListProps } from "./use-session-list-props.js";

/**
 * Sessions below 1280: the existing drawer (S7). The container reads the
 * stores through `useSessionListProps`; `SessionList` draws the rows. At
 * ≥1280 Sessions is the pane beside the transcript instead (`SessionsPane`).
 */
export function SessionDrawer({
  returnFocus,
  open,
  onClose,
  onResume,
  onOpenTracker,
}: {
  open: boolean;
  onClose: () => void;
  onResume: (sessionId: string) => void;
  /** Open a tracked session from its Working row; defaults to `onResume`. */
  onOpenTracker?: (sessionId: string) => void;
  returnFocus?: boolean;
}) {
  const props = useSessionListProps({
    visible: open,
    onResume,
    onOpenTracker: onOpenTracker ?? onResume,
    onLeave: onClose,
  });

  // Pressing Sessions while it is open (D52 N3): the drawer body and the list
  // go to the top, and focus goes to the first Working row; then the session
  // in view, the first row, and the heading of an empty list.
  const panelRef = useRef<HTMLElement>(null);
  const { deletion, overlay, indicator } = useSessionDeletion(
    panelRef,
    open,
    false,
    props.onOpenTracker,
  );
  useDestinationPress("sessions", ({ keyboard }) => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    scrollToStart(panel);
    const row = (sel: string) => panel.querySelector<HTMLElement>(sel);
    focusFirst(
      [
        row('[data-working-row] [role="button"]'),
        row('[data-session-row] [role="button"][aria-current="true"]'),
        row('[data-session-row] [role="button"]'),
        row("[data-destination-heading]"),
      ],
      keyboard,
    );
  });

  return (
    <SlidePanel
      open={open}
      onClose={onClose}
      title="Sessions"
      headerAction={indicator}
      wide
      destination
      panelRef={panelRef}
      returnFocus={returnFocus}
      headerExtra={<LimitedChip />}
    >
      {overlay}
      <SessionList {...props} deletion={deletion} />
    </SlidePanel>
  );
}

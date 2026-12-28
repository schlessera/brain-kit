import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

export interface Announcement {
  /** The event's identity: one key is said once while it lasts. */
  key: string;
  text: string;
  assertive?: boolean;
}

/**
 * A live region and the function that speaks through it. Each call replaces
 * the text with a new node, so the same words are said again when they are
 * true again. Closing the surface (`open`) empties the region: one that is
 * mounted with text can be read out again at the next opening.
 */
export function useAnnouncer(
  role: "status" | "alert",
  open: boolean,
): [ReactNode, (text: string) => void] {
  const [said, setSaid] = useState({ text: "", turn: 0 });
  if (!open && said.text) setSaid({ text: "", turn: said.turn });
  const say = useCallback((text: string) => setSaid((p) => ({ text, turn: p.turn + 1 })), []);
  return [
    <div key={role} role={role} className="bk-sr-only">
      {said.text ? <span key={said.turn}>{said.text}</span> : null}
    </div>,
    say,
  ];
}

/**
 * Says each shown condition once, when it appears while the surface is open.
 * What is already there on opening is the surface's own text and is not said.
 *
 * `active` holds the key of every condition that is true, shown or not. A
 * condition hidden behind a more urgent one is said when it is first shown,
 * and not again when it comes back to the front. Once it has ended, the same
 * key is a new event.
 */
export function useAnnounceOnce(
  open: boolean,
  active: readonly string[],
  shown: readonly Announcement[],
): ReactNode {
  const [polite, sayPolite] = useAnnouncer("status", open);
  const [alert, sayAlert] = useAnnouncer("alert", open);
  const said = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!open) {
      said.current = null;
      return;
    }
    const before = said.current;
    const fresh = before ? shown.filter((a) => !before.has(a.key)) : [];
    const known = new Set([...(before ?? []), ...shown.map((a) => a.key)]);
    said.current = new Set(active.filter((key) => known.has(key)));
    const words = (assertive: boolean) => [
      ...new Set(fresh.filter((a) => Boolean(a.assertive) === assertive).map((a) => a.text)),
    ];
    const urgent = words(true);
    const calm = words(false);
    if (urgent.length) sayAlert(urgent.join(" "));
    if (calm.length) sayPolite(calm.join(" "));
  });
  return (
    <>
      {polite}
      {alert}
    </>
  );
}

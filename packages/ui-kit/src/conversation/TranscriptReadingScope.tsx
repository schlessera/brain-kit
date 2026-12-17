import { createContext, useMemo, type ReactNode } from "react";

interface TranscriptReadingScopeProps {
  onRead: (opener: HTMLElement) => void;
  returnFocus: () => HTMLElement | null;
  children: ReactNode;
}

export const ReadingOwner = createContext<Omit<TranscriptReadingScopeProps, "children"> | null>(
  null,
);

/** Concrete transcript lifetime coordination; canonical entries stay in the host timeline. */
export function TranscriptReadingScope({
  onRead,
  returnFocus,
  children,
}: TranscriptReadingScopeProps) {
  const owner = useMemo(() => ({ onRead, returnFocus }), [onRead, returnFocus]);
  return <ReadingOwner.Provider value={owner}>{children}</ReadingOwner.Provider>;
}

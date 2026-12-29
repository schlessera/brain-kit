import { createStore } from "zustand/vanilla";

/** The one session an open export sheet is bound to (#2778). It never follows the chat in view. */
export interface SessionExportTarget {
  readonly sessionId: string;
  readonly title: string;
}

export interface SessionExportState {
  sheet: SessionExportTarget | null;
  open: (target: SessionExportTarget) => void;
  close: () => void;
}

export function createSessionExportStore() {
  return createStore<SessionExportState>((set) => ({
    sheet: null,
    open: (sheet) => set({ sheet }),
    close: () => set({ sheet: null }),
  }));
}

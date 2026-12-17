import type { ReactNode } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import { useUIStore } from "../../stores/ui-store.js";
import type { ActiveView } from "../../stores/ui-state.js";
import { ErrorBoundary } from "./error-boundary.js";
import { PageFallback, componentNames } from "./page-boundary-fallback.js";

export { componentNames };

/** The visible name of each page (the activity view is labelled Actions, D52). */
const PAGE_NAMES: Record<ActiveView, string> = {
  chat: "Chat",
  graph: "Graph",
  activity: "Actions",
};

interface PageBoundaryProps {
  children: ReactNode;
  /** Test hook: observe a reload without navigating. */
  reload?: () => void;
}

/**
 * The boundary inside `AppShell`'s `<main>` (#1377). A page that throws, or a
 * lazy chunk a deploy has replaced, is answered in place of the page while
 * the rail, tab bar and dialogs stay usable. Changing the view or the root
 * (an account switch) resets it.
 */
export function PageBoundary({ children, reload }: PageBoundaryProps) {
  const root = useBrainUiRoot();
  const view = useUIStore((s) => s.activeView);
  return (
    <ErrorBoundary
      resetKeys={[view, root]}
      onError={(error) =>
        console.error(`[boundary:page] The ${PAGE_NAMES[view]} page failed.`, error)
      }
      fallback={(state) => <PageFallback {...state} view={view} reload={reload} />}
    >
      {children}
    </ErrorBoundary>
  );
}
